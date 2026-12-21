from __future__ import annotations

import sqlite3
import tempfile
import unittest
from pathlib import Path

from backend import server as backend_server
from backend.indexer import DurableIndexer, IndexerEvent, LedgerGapError


class RecordingMetrics:
    def __init__(self) -> None:
        self.counters: dict[tuple[str, tuple[tuple[str, str], ...]], int] = {}
        self.gauges: dict[tuple[str, tuple[tuple[str, str], ...]], float] = {}

    @staticmethod
    def _key(name: str, labels: dict[str, str] | None) -> tuple[str, tuple[tuple[str, str], ...]]:
        return name, tuple(sorted((labels or {}).items()))

    def inc_counter(self, name, labels=None, amount=1) -> None:
        key = self._key(name, labels)
        self.counters[key] = self.counters.get(key, 0) + amount

    def set_gauge(self, name, value, labels=None) -> None:
        self.gauges[self._key(name, labels)] = float(value)

    def counter(self, name: str, outcome: str | None = None) -> int:
        labels = {"outcome": outcome} if outcome else None
        return self.counters.get(self._key(name, labels), 0)

    def gauge(self, name: str) -> float | None:
        return self.gauges.get(self._key(name, None))


class FakeRpc:
    def __init__(
        self,
        chainhead: int,
        live_ranges: list[tuple[int, int]],
        backfill_ranges: list[tuple[int, int]],
        events: list[IndexerEvent],
    ) -> None:
        self.chainhead = chainhead
        self.live_ranges = live_ranges
        self.backfill_ranges = backfill_ranges
        self.events = events
        self.range_requests: list[tuple[int, int, bool]] = []

    def get_latest_ledger(self) -> int:
        return self.chainhead

    def get_ledger_ranges(self, start_ledger, end_ledger, *, backfill=False):
        self.range_requests.append((start_ledger, end_ledger, backfill))
        return self.backfill_ranges if backfill else self.live_ranges

    def get_events(self, start_ledger, end_ledger):
        return [
            event
            for event in self.events
            if start_ledger <= event.ledger <= end_ledger
        ]


def _event(ledger: int, index: int = 0) -> IndexerEvent:
    return IndexerEvent(
        ledger=ledger,
        tx_hash=f"tx-{ledger}",
        event_index=index,
        payload={"ledger": ledger, "value": f"event-{ledger}-{index}"},
    )


def _create_projection(database_path: Path) -> None:
    with sqlite3.connect(database_path) as connection:
        connection.execute(
            "CREATE TABLE projection (ledger INTEGER, value TEXT)"
        )


def _apply_event(connection: sqlite3.Connection, event: IndexerEvent) -> None:
    connection.execute(
        "INSERT INTO projection VALUES (?, ?)",
        (event.ledger, event.payload["value"]),
    )


class DurableIndexerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.database_path = Path(self.temp_dir.name) / "indexer.sqlite"
        _create_projection(self.database_path)
        self.metrics = RecordingMetrics()

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def _projection_rows(self) -> list[tuple[int, str]]:
        with sqlite3.connect(self.database_path) as connection:
            return connection.execute(
                "SELECT ledger, value FROM projection ORDER BY ledger, value"
            ).fetchall()

    def test_failed_mid_batch_rolls_back_events_projection_and_cursor(self) -> None:
        def fail_mid_batch(connection, event):
            _apply_event(connection, event)
            if event.ledger == 2:
                raise RuntimeError("simulated process failure")

        first_process = DurableIndexer(
            self.database_path, fail_mid_batch, metrics=self.metrics
        )
        with self.assertRaisesRegex(RuntimeError, "simulated process failure"):
            first_process.ingest_batch(1, 2, [_event(1), _event(2)])
        self.assertEqual(first_process.cursor_ledger, 0)
        self.assertEqual(self._projection_rows(), [])

        restarted_process = DurableIndexer(
            self.database_path, _apply_event, metrics=self.metrics
        )
        self.assertEqual(
            restarted_process.ingest_batch(1, 2, [_event(1), _event(2)]), 2
        )
        self.assertEqual(restarted_process.cursor_ledger, 2)
        self.assertEqual(len(self._projection_rows()), 2)

    def test_duplicate_delivery_and_post_commit_replay_apply_once(self) -> None:
        indexer = DurableIndexer(
            self.database_path, _apply_event, metrics=self.metrics
        )
        events = [_event(1), _event(1), _event(2)]

        self.assertEqual(indexer.ingest_batch(1, 2, events), 2)
        restarted_indexer = DurableIndexer(
            self.database_path, _apply_event, metrics=self.metrics
        )
        self.assertEqual(restarted_indexer.ingest_batch(1, 2, events), 0)

        self.assertEqual(restarted_indexer.cursor_ledger, 2)
        self.assertEqual(len(self._projection_rows()), 2)
        self.assertEqual(
            self.metrics.counter("karis_indexer_ingestion_events_total", "applied"),
            2,
        )
        self.assertEqual(
            self.metrics.counter("karis_indexer_dedupe_drops_total"), 4
        )

    def test_gap_is_backfilled_and_adversarial_ranges_are_normalized(self) -> None:
        indexer = DurableIndexer(
            self.database_path, _apply_event, metrics=self.metrics
        )
        rpc = FakeRpc(
            chainhead=5,
            live_ranges=[(4, 5), (1, 2), (2, 2)],
            backfill_ranges=[(3, 3)],
            events=[_event(ledger) for ledger in range(1, 6)],
        )

        self.assertEqual(indexer.sync_once(rpc), 5)
        self.assertIn((3, 3, True), rpc.range_requests)
        self.assertEqual(indexer.cursor_ledger, 5)
        self.assertEqual(len(self._projection_rows()), 5)
        self.assertEqual(self.metrics.gauge("karis_indexer_backfill_mode"), 0)
        self.assertEqual(
            self.metrics.gauge("karis_indexer_backfill_progress_ledger"), 3
        )
        self.assertEqual(
            self.metrics.counter("karis_indexer_backfill_runs_total", "completed"),
            1,
        )
        self.assertEqual(
            self.metrics.counter("karis_indexer_backfill_events_total", "applied"),
            5,
        )
        self.assertEqual(
            self.metrics.gauge("karis_indexer_cursor_lag_ledgers"), 0
        )

    def test_unrecovered_gap_keeps_cursor_and_exposes_lag(self) -> None:
        indexer = DurableIndexer(
            self.database_path, _apply_event, metrics=self.metrics
        )
        rpc = FakeRpc(
            chainhead=4,
            live_ranges=[(1, 2), (4, 4)],
            backfill_ranges=[],
            events=[_event(ledger) for ledger in range(1, 5)],
        )

        with self.assertRaisesRegex(LedgerGapError, "did not cover"):
            indexer.sync_once(rpc)

        self.assertEqual(indexer.cursor_ledger, 0)
        self.assertEqual(self._projection_rows(), [])
        self.assertEqual(self.metrics.gauge("karis_indexer_backfill_mode"), 1)
        self.assertEqual(
            self.metrics.gauge("karis_indexer_cursor_lag_ledgers"), 4
        )
        self.assertEqual(
            self.metrics.counter("karis_indexer_backfill_runs_total", "failed"),
            1,
        )

    def test_cursor_and_lag_are_exported_in_backend_metrics(self) -> None:
        indexer = DurableIndexer(
            self.database_path, _apply_event, metrics=backend_server.METRICS
        )
        rpc = FakeRpc(
            chainhead=1,
            live_ranges=[(1, 1)],
            backfill_ranges=[],
            events=[_event(1)],
        )

        indexer.sync_once(rpc)
        exposition = backend_server.METRICS.render()

        self.assertIn("karis_indexer_cursor_ledger 1.0", exposition)
        self.assertIn("karis_indexer_cursor_lag_ledgers 0.0", exposition)
        applied_line = next(
            line
            for line in exposition.splitlines()
            if line.startswith(
                'karis_indexer_ingestion_events_total{outcome="applied"} '
            )
        )
        self.assertGreaterEqual(float(applied_line.rsplit(" ", 1)[1]), 1)


if __name__ == "__main__":
    unittest.main()
