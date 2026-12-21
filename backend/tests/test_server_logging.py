import json
import logging
from http.server import HTTPServer
from threading import Thread
from urllib.error import HTTPError
from urllib.request import urlopen

import pytest
from stellar_sdk import StrKey

from backend import server as backend_server


def _start_server():
    http_server = HTTPServer(("127.0.0.1", 0), backend_server.Handler)
    thread = Thread(target=http_server.serve_forever)
    thread.start()
    return http_server, thread, f"http://127.0.0.1:{http_server.server_port}"


def _stop_server(http_server, thread):
    http_server.shutdown()
    thread.join()
    http_server.server_close()


def _scrape_metrics(base_url):
    with urlopen(f"{base_url}/metrics") as response:
        assert response.status == 200
        content_type = response.headers.get("Content-Type", "")
        body = response.read().decode("utf-8")
    return content_type, body


def _sample_value(body, metric_name, labels=None):
    """Return the value of the first sample line matching metric_name/labels."""
    for line in body.splitlines():
        if not line or line.startswith("#"):
            continue
        if labels:
            expected_prefix = f"{metric_name}{{{labels}}}"
            if line.startswith(expected_prefix + " "):
                return float(line.split(" ")[-1])
        elif line.startswith(metric_name + " "):
            return float(line.split(" ")[-1])
    return None


def test_metrics_endpoint_exposes_documented_series(monkeypatch):
    monkeypatch.setattr(
        backend_server, "_read_escrow_summary", lambda _contract_id: {"status": "open"}
    )
    http_server, thread, base_url = _start_server()
    try:
        contract_id = StrKey.encode_contract(bytes([2]) * 32)
        with urlopen(f"{base_url}/api/contracts/{contract_id}/summary") as response:
            assert response.status == 200
        content_type, body = _scrape_metrics(base_url)
    finally:
        _stop_server(http_server, thread)

    assert "text/plain" in content_type
    assert "# HELP" in body
    assert "# TYPE" in body
    for metric_name in (
        "karis_indexer_ingestion_events_total",
        "karis_indexer_cursor_lag_ledgers",
        "karis_rpc_requests_total",
        "karis_rpc_retries_total",
        "karis_rpc_breaker_state",
        "karis_http_requests_total",
        "karis_http_request_duration_seconds_bucket",
        "karis_http_request_duration_seconds_count",
        "karis_http_request_duration_seconds_sum",
        "karis_contract_errors_total",
        "karis_dedupe_drops_total",
    ):
        assert metric_name in body, f"missing metric {metric_name}"


def test_metrics_counters_are_monotonic_under_load(monkeypatch):
    monkeypatch.setattr(
        backend_server, "_read_escrow_summary", lambda _contract_id: {"status": "open"}
    )
    http_server, thread, base_url = _start_server()
    try:
        contract_id = StrKey.encode_contract(bytes([3]) * 32)
        _, before_body = _scrape_metrics(base_url)
        before = _sample_value(
            before_body,
            "karis_http_requests_total",
            'route="/api/contracts/{contract_id}/summary",status="200"',
        )
        for _ in range(5):
            with urlopen(f"{base_url}/api/contracts/{contract_id}/summary") as response:
                assert response.status == 200
        _, after_body = _scrape_metrics(base_url)
        after = _sample_value(
            after_body,
            "karis_http_requests_total",
            'route="/api/contracts/{contract_id}/summary",status="200"',
        )
    finally:
        _stop_server(http_server, thread)

    assert before is not None and after is not None
    assert after >= before + 5


def test_metrics_endpoint_is_scrape_safe(monkeypatch, caplog):
    caplog.set_level(logging.INFO, logger="karis_ky.backend")
    http_server, thread, base_url = _start_server()
    try:
        for _ in range(3):
            _scrape_metrics(base_url)
    finally:
        _stop_server(http_server, thread)

    records = [json.loads(record.message) for record in caplog.records]
    assert not [r for r in records if r.get("event") == "escrow.summary"]


def test_http_latency_histogram_buckets_and_error_codes_per_route(monkeypatch):
    def fail_summary(_contract_id):
        raise RuntimeError("RPC unavailable")

    monkeypatch.setattr(backend_server, "_read_escrow_summary", fail_summary)
    http_server, thread, base_url = _start_server()
    try:
        contract_id = StrKey.encode_contract(bytes([4]) * 32)
        with pytest.raises(HTTPError) as failed_error:
            urlopen(f"{base_url}/api/contracts/{contract_id}/summary")
        assert failed_error.value.code == 502
        _, body = _scrape_metrics(base_url)
    finally:
        _stop_server(http_server, thread)

    assert "karis_http_request_duration_seconds_bucket" in body
    assert 'le="+Inf"' in body
    count = _sample_value(
        body,
        "karis_http_request_duration_seconds_count",
        'route="/api/contracts/{contract_id}/summary"',
    )
    assert count is not None and count >= 1
    error_count = _sample_value(
        body,
        "karis_contract_errors_total",
        'route="/api/contracts/{contract_id}/summary",code="502"',
    )
    assert error_count is not None and error_count >= 1


def test_summary_logs_include_escrow_id_for_every_outcome(monkeypatch, caplog):
    contract_id = StrKey.encode_contract(bytes(32))
    success_id = StrKey.encode_contract(bytes([1]) * 32)
    monkeypatch.setattr(
        backend_server, "_read_escrow_summary", lambda _contract_id: {"status": "open"}
    )
    caplog.set_level(logging.INFO, logger="karis_ky.backend")

    http_server = HTTPServer(("127.0.0.1", 0), backend_server.Handler)
    thread = Thread(target=http_server.serve_forever)
    thread.start()
    base_url = f"http://127.0.0.1:{http_server.server_port}"
    try:
        with urlopen(f"{base_url}/api/contracts/{success_id}/summary") as response:
            assert response.status == 200

        with pytest.raises(HTTPError) as invalid_error:
            urlopen(f"{base_url}/api/contracts/not-a-contract/summary")
        assert invalid_error.value.code == 400

        def fail_summary(_contract_id):
            raise RuntimeError("RPC unavailable")

        monkeypatch.setattr(
            backend_server, "_read_escrow_summary", fail_summary
        )
        with pytest.raises(HTTPError) as failed_error:
            urlopen(f"{base_url}/api/contracts/{contract_id}/summary")
        assert failed_error.value.code == 502
    finally:
        http_server.shutdown()
        thread.join()
        http_server.server_close()

    records = [json.loads(record.message) for record in caplog.records]
    assert [
        (record["event"], record["escrow_id"], record["status"], record["level"])
        for record in records
    ] == [
        ("escrow.summary", success_id, 200, "info"),
        ("escrow.summary", "not-a-contract", 400, "warn"),
        ("escrow.summary", contract_id, 502, "error"),
    ]
