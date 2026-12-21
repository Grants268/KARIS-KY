import json

import pytest
from backend import backup_escrow_state as backup
from stellar_sdk.contract import ContractClient


class FakeServer:
    server_url = "https://rpc.example.test"


def test_build_snapshot_with_successful_rpc_responses(monkeypatch):
    calls = []

    def invoke(self, function_name, args, source=None):
        calls.append(function_name)
        if function_name == "get_escrow":
            return {"status": 0, "funded_amount": 125}
        if function_name == "get_unique_funder_count":
            return 2
        return {"entrypoint": function_name}

    monkeypatch.setattr(ContractClient, "invoke", invoke)

    snapshot = backup.build_snapshot(
        FakeServer(), "C" + "A" * 55, "test network", []
    )

    assert snapshot["escrow"] == {"status": 0, "funded_amount": 125}
    assert snapshot["unique_funder_count"] == 2
    assert snapshot["funding_token"] == {"entrypoint": "get_funding_token"}
    assert len(calls) == 16


def test_build_snapshot_records_rpc_errors(monkeypatch):
    def invoke(self, function_name, args, source=None):
        if function_name == "get_escrow":
            raise RuntimeError("RPC unavailable")
        return function_name

    monkeypatch.setattr(ContractClient, "invoke", invoke)

    snapshot = backup.build_snapshot(
        FakeServer(), "C" + "A" * 55, "test network", []
    )

    assert snapshot["escrow"] == {"__error": "RPC unavailable"}
    assert snapshot["schema_version"] == "get_version"


def test_build_snapshot_records_malformed_rpc_responses(monkeypatch):
    def invoke(self, function_name, args, source=None):
        if function_name == "get_escrow":
            raise ValueError("malformed simulation response")
        return function_name

    monkeypatch.setattr(ContractClient, "invoke", invoke)

    snapshot = backup.build_snapshot(
        FakeServer(), "C" + "A" * 55, "test network", []
    )

    assert snapshot["escrow"] == {"__error": "malformed simulation response"}


def test_snapshot_round_trip_export_import_export(tmp_path):
    original = {
        "escrow": {"status": 1, "funded_amount": 125},
        "investors": {"GTEST": {"contribution": 125}},
    }

    exported = backup.export_snapshot(
        original,
        "C" + "A" * 55,
        123456,
        "20261122T033000Z",
    )
    backup_path = tmp_path / "snapshot.json"
    backup_path.write_text(json.dumps(exported), encoding="utf-8")

    imported = backup.import_snapshot(str(backup_path))
    re_exported = backup.export_snapshot(
        imported,
        "C" + "A" * 55,
        123456,
        "20261122T033000Z",
    )

    assert re_exported["state"] == original
    assert re_exported == exported


def test_corrupted_snapshot_is_rejected(tmp_path):
    exported = backup.export_snapshot(
        {"escrow": {"status": 1, "funded_amount": 125}},
        "C" + "A" * 55,
        123456,
    )
    exported["state"]["escrow"]["funded_amount"] = 999

    backup_path = tmp_path / "corrupted.json"
    backup_path.write_text(json.dumps(exported), encoding="utf-8")

    with pytest.raises(ValueError, match="checksum mismatch"):
        backup.import_snapshot(str(backup_path))


def test_incremental_capture_only_includes_changed_keys():
    previous = {
        "escrow": {"status": 1, "funded_amount": 125},
        "investors": {"GTEST": {"contribution": 125}},
        "funding_token": "TOKEN",
    }
    current = {
        "escrow": {"status": 1, "funded_amount": 250},
        "investors": {"GTEST": {"contribution": 125}},
        "funding_token": "TOKEN",
    }

    delta = backup.build_incremental_delta(previous, current)

    assert set(delta["changed"]) == {"escrow"}
    assert delta["changed"]["escrow"] == {"status": 1, "funded_amount": 250}
    assert delta["removed"] == []
    assert delta["unchanged_keys"] == ["funding_token", "investors"]


def test_incremental_capture_records_removed_keys():
    previous = {"escrow": {"status": 1}, "legacy": {"x": 1}}
    current = {"escrow": {"status": 1}}

    delta = backup.build_incremental_delta(previous, current)

    assert delta["changed"] == {}
    assert delta["removed"] == ["legacy"]


def test_incremental_capture_watermark_round_trip(tmp_path):
    base = backup.export_snapshot(
        {"escrow": {"status": 1, "funded_amount": 125}},
        "C" + "A" * 55,
        100,
        "20261122T033000Z",
    )
    base_path = tmp_path / "base.json"
    base_path.write_text(json.dumps(base), encoding="utf-8")

    delta = backup.build_incremental_delta(
        base["state"],
        {"escrow": {"status": 1, "funded_amount": 250}},
    )
    incremental = backup.export_incremental_snapshot(
        delta,
        "C" + "A" * 55,
        200,
        base_ledger=100,
        base_checksum=base["checksum"],
        captured_at="20261122T040000Z",
    )
    inc_path = tmp_path / "incremental.json"
    inc_path.write_text(json.dumps(incremental), encoding="utf-8")

    restored = backup.restore_incremental_snapshot(
        str(base_path), str(inc_path)
    )

    assert restored["state"]["escrow"]["funded_amount"] == 250
    assert restored["ledger"] == 200


def test_incremental_capture_rejects_base_checksum_mismatch(tmp_path):
    base = backup.export_snapshot(
        {"escrow": {"status": 1, "funded_amount": 125}},
        "C" + "A" * 55,
        100,
    )
    base_path = tmp_path / "base.json"
    base_path.write_text(json.dumps(base), encoding="utf-8")

    delta = backup.build_incremental_delta(
        base["state"],
        {"escrow": {"status": 1, "funded_amount": 250}},
    )
    incremental = backup.export_incremental_snapshot(
        delta,
        "C" + "A" * 55,
        200,
        base_ledger=100,
        base_checksum="0" * 64,
    )
    inc_path = tmp_path / "incremental.json"
    inc_path.write_text(json.dumps(incremental), encoding="utf-8")

    with pytest.raises(ValueError, match="base checksum"):
        backup.restore_incremental_snapshot(str(base_path), str(inc_path))


def test_manifest_lists_every_artifact_with_sha256(tmp_path):
    snapshot = backup.export_snapshot(
        {"escrow": {"status": 1, "funded_amount": 125}},
        "C" + "A" * 55,
        123456,
        "20261122T033000Z",
    )
    snapshot_path = tmp_path / "snapshot.json"
    snapshot_path.write_text(json.dumps(snapshot), encoding="utf-8")

    manifest = backup.build_manifest(
        [str(snapshot_path)],
        schema_version=snapshot["schema_version"],
        capture_range={"from_ledger": 0, "to_ledger": 123456},
    )

    assert manifest["schema_version"] == snapshot["schema_version"]
    assert manifest["capture_range"] == {
        "from_ledger": 0,
        "to_ledger": 123456,
    }
    assert len(manifest["artifacts"]) == 1
    artifact = manifest["artifacts"][0]
    assert artifact["path"] == "snapshot.json"
    assert artifact["sha256"] == backup.sha256_file(str(snapshot_path))
    assert len(artifact["sha256"]) == 64


def test_manifest_verification_accepts_untampered_artifacts(tmp_path):
    snapshot = backup.export_snapshot(
        {"escrow": {"status": 1, "funded_amount": 125}},
        "C" + "A" * 55,
        123456,
    )
    snapshot_path = tmp_path / "snapshot.json"
    snapshot_path.write_text(json.dumps(snapshot), encoding="utf-8")

    manifest = backup.build_manifest(
        [str(snapshot_path)],
        schema_version=snapshot["schema_version"],
        capture_range={"from_ledger": 0, "to_ledger": 123456},
    )
    manifest_path = tmp_path / "manifest.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    verified = backup.verify_manifest(str(manifest_path), str(tmp_path))

    assert verified["artifacts"][0]["sha256"] == manifest["artifacts"][0]["sha256"]


def test_tampered_manifest_is_rejected(tmp_path):
    snapshot = backup.export_snapshot(
        {"escrow": {"status": 1, "funded_amount": 125}},
        "C" + "A" * 55,
        123456,
    )
    snapshot_path = tmp_path / "snapshot.json"
    snapshot_path.write_text(json.dumps(snapshot), encoding="utf-8")

    manifest = backup.build_manifest(
        [str(snapshot_path)],
        schema_version=snapshot["schema_version"],
        capture_range={"from_ledger": 0, "to_ledger": 123456},
    )
    manifest["artifacts"][0]["sha256"] = "0" * 64
    manifest_path = tmp_path / "manifest.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    with pytest.raises(ValueError, match="manifest"):
        backup.verify_manifest(str(manifest_path), str(tmp_path))


def test_tampered_artifact_is_rejected_by_manifest(tmp_path):
    snapshot = backup.export_snapshot(
        {"escrow": {"status": 1, "funded_amount": 125}},
        "C" + "A" * 55,
        123456,
    )
    snapshot_path = tmp_path / "snapshot.json"
    snapshot_path.write_text(json.dumps(snapshot), encoding="utf-8")

    manifest = backup.build_manifest(
        [str(snapshot_path)],
        schema_version=snapshot["schema_version"],
        capture_range={"from_ledger": 0, "to_ledger": 123456},
    )
    manifest_path = tmp_path / "manifest.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    snapshot_path.write_text(
        json.dumps({**snapshot, "ledger": 999999}), encoding="utf-8"
    )

    with pytest.raises(ValueError, match="manifest"):
        backup.verify_manifest(str(manifest_path), str(tmp_path))


def test_manifest_missing_artifact_is_rejected(tmp_path):
    snapshot = backup.export_snapshot(
        {"escrow": {"status": 1, "funded_amount": 125}},
        "C" + "A" * 55,
        123456,
    )
    snapshot_path = tmp_path / "snapshot.json"
    snapshot_path.write_text(json.dumps(snapshot), encoding="utf-8")

    manifest = backup.build_manifest(
        [str(snapshot_path)],
        schema_version=snapshot["schema_version"],
        capture_range={"from_ledger": 0, "to_ledger": 123456},
    )
    manifest_path = tmp_path / "manifest.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    snapshot_path.unlink()

    with pytest.raises(ValueError, match="manifest"):
        backup.verify_manifest(str(manifest_path), str(tmp_path))


def test_restore_refuses_when_manifest_does_not_match(tmp_path):
    snapshot = backup.export_snapshot(
        {"escrow": {"status": 1, "funded_amount": 125}},
        "C" + "A" * 55,
        123456,
    )
    snapshot_path = tmp_path / "snapshot.json"
    snapshot_path.write_text(json.dumps(snapshot), encoding="utf-8")

    manifest = backup.build_manifest(
        [str(snapshot_path)],
        schema_version=snapshot["schema_version"],
        capture_range={"from_ledger": 0, "to_ledger": 123456},
    )
    manifest["artifacts"][0]["sha256"] = "f" * 64
    manifest_path = tmp_path / "manifest.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    with pytest.raises(ValueError, match="manifest"):
        backup.restore_from_manifest(str(manifest_path), str(tmp_path))


# ---------------------------------------------------------------------------
# Config validation tests (issue #1108)
# ---------------------------------------------------------------------------

VALID_ENV_MATRIX = {
    "local": {
        "STELLAR_NETWORK": "local",
        "STELLAR_RPC_URL": "http://localhost:8000/soroban/rpc",
        "STELLAR_NETWORK_PASSPHRASE": "Standalone Network ; February 2017",
        "ESCROW_CONTRACT_ID": "C" + "A" * 55,
        "CORS_ORIGINS": "http://localhost:3000",
    },
    "testnet": {
        "STELLAR_NETWORK": "testnet",
        "STELLAR_RPC_URL": "https://soroban-testnet.stellar.org",
        "STELLAR_NETWORK_PASSPHRASE": "Test SDF Network ; September 2015",
        "ESCROW_CONTRACT_ID": "C" + "B" * 55,
        "CORS_ORIGINS": "https://app.example.test",
    },
    "mainnet": {
        "STELLAR_NETWORK": "mainnet",
        "STELLAR_RPC_URL": "https://soroban.stellar.org",
        "STELLAR_NETWORK_PASSPHRASE": "Public Global Stellar Network ; September 2015",
        "ESCROW_CONTRACT_ID": "C" + "C" * 55,
        "CORS_ORIGINS": "https://app.example.com",
    },
}


@pytest.mark.parametrize("environment", sorted(VALID_ENV_MATRIX))
def test_config_accepts_full_valid_set_per_environment(environment):
    from backend import config

    env = dict(VALID_ENV_MATRIX[environment])
    cfg = config.load_config(env)

    assert cfg.network == environment
    assert cfg.rpc_url == env["STELLAR_RPC_URL"]
    assert cfg.network_passphrase == env["STELLAR_NETWORK_PASSPHRASE"]
    assert cfg.contract_id == env["ESCROW_CONTRACT_ID"]
    assert cfg.cors_origins == [env["CORS_ORIGINS"]]


def test_config_reports_missing_required_variables():
    from backend import config

    with pytest.raises(config.ConfigError) as excinfo:
        config.load_config({})

    report = excinfo.value.report
    missing = {item.key for item in report if item.code == "missing"}
    assert {
        "STELLAR_NETWORK",
        "STELLAR_RPC_URL",
        "STELLAR_NETWORK_PASSPHRASE",
        "ESCROW_CONTRACT_ID",
    } <= missing


def test_config_rejects_unknown_network():
    from backend import config

    env = dict(VALID_ENV_MATRIX["testnet"])
    env["STELLAR_NETWORK"] = "devnet"

    with pytest.raises(config.ConfigError) as excinfo:
        config.load_config(env)

    assert any(item.key == "STELLAR_NETWORK" for item in excinfo.value.report)


def test_config_rejects_malformed_rpc_url():
    from backend import config

    env = dict(VALID_ENV_MATRIX["testnet"])
    env["STELLAR_RPC_URL"] = "not-a-url"

    with pytest.raises(config.ConfigError) as excinfo:
        config.load_config(env)

    assert any(item.key == "STELLAR_RPC_URL" for item in excinfo.value.report)


def test_config_rejects_malformed_contract_id():
    from backend import config

    env = dict(VALID_ENV_MATRIX["testnet"])
    env["ESCROW_CONTRACT_ID"] = "not-a-contract-id"

    with pytest.raises(config.ConfigError) as excinfo:
        config.load_config(env)

    assert any(item.key == "ESCROW_CONTRACT_ID" for item in excinfo.value.report)


def test_config_rejects_passphrase_rpc_mismatch():
    from backend import config

    env = dict(VALID_ENV_MATRIX["testnet"])
    env["STELLAR_NETWORK_PASSPHRASE"] = VALID_ENV_MATRIX["mainnet"][
        "STELLAR_NETWORK_PASSPHRASE"
    ]

    with pytest.raises(config.ConfigError) as excinfo:
        config.load_config(env)

    assert any(
        item.code == "inconsistent" for item in excinfo.value.report
    )


def test_config_rejects_malformed_cors_origins():
    from backend import config

    env = dict(VALID_ENV_MATRIX["testnet"])
    env["CORS_ORIGINS"] = "not a url,also bad"

    with pytest.raises(config.ConfigError) as excinfo:
        config.load_config(env)

    assert any(item.key == "CORS_ORIGINS" for item in excinfo.value.report)


def test_config_error_report_is_itemized_and_actionable():
    from backend import config

    env = dict(VALID_ENV_MATRIX["testnet"])
    env["STELLAR_RPC_URL"] = "not-a-url"
    env["ESCROW_CONTRACT_ID"] = "bad"

    with pytest.raises(config.ConfigError) as excinfo:
        config.load_config(env)

    message = str(excinfo.value)
    assert "STELLAR_RPC_URL" in message
    assert "ESCROW_CONTRACT_ID" in message
    assert len(excinfo.value.report) >= 2