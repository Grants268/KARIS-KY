"""Crash-safe event indexing primitives for a single-writer backend."""

from __future__ import annotations

import json
import logging
import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Mapping, Protocol, Sequence


LOGGER = logging.getLogger("karis_ky.indexer")


@dataclass(frozen=True)
class IndexerEvent:
    ledger: int
    tx_hash: str
    event_index: int
    payload: Mapping[str, object]

    @property
    def idempotency_key(self) -> tuple[int, str, int]:
        return self.ledger, self.tx_hash, self.event_index


class LedgerRpc(Protocol):
    def get_latest_ledger(self) -> int: ...

    def get_ledger_ranges(
        self, start_ledger: int, end_ledger: int, *, backfill: bool = False
    ) -> Sequence[tuple[int, int]]: ...

    def get_events(
        self, start_ledger: int, end_ledger: int
    ) -> Sequence[IndexerEvent]: ...


class MetricsSink(Protocol):
    def inc_counter(
        self, name: str, labels: Mapping[str, str] | None = None, amount: int = 1
    ) -> None: ...

    def set_gauge(
        self, name: str, value: float, labels: Mapping[str, str] | None = None
    ) -> None: ...


class LedgerGapError(RuntimeError):
    """Raised when neither the live nor backfill RPC can cover a ledger gap."""


ApplyEvent = Callable[[sqlite3.Connection, IndexerEvent], None]


class DurableIndexer:
    """Applies event projections and advances their ledger cursor atomically.

    ``apply_event`` must write projection state through the supplied SQLite
    connection. External side effects should be emitted from a transactional
    outbox rather than performed inside the callback.
    """

    def __init__(
        self,
        database_path: str | Path,
        apply_event: ApplyEvent,
        *,
        start_ledger: int = 1,
        metrics: MetricsSink | None = None,
    ) -> None:
        if start_ledger < 1:
            raise ValueError("start_ledger must be a positive ledger sequence")
        self.database_path = Path(database_path)
        if str(database_path) == ":memory:":
            raise ValueError("DurableIndexer requires a persistent SQLite database")
        self.database_path.parent.mkdir(parents=True, exist_ok=True)
        self.apply_event = apply_event
        self.metrics = metrics
        self._initialize(start_ledger - 1)
        self._set_gauge("karis_indexer_cursor_ledger", self.cursor_ledger)

    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.database_path, timeout=30)
        connection.execute("PRAGMA synchronous = FULL")
        return connection

    def _initialize(self, initial_cursor: int) -> None:
        connection = self._connect()
        try:
            connection.execute("PRAGMA journal_mode = WAL")
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS indexer_state (
                    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                    cursor_ledger INTEGER NOT NULL
                )
                """
            )
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS applied_events (
                    ledger INTEGER NOT NULL,
                    tx_hash TEXT NOT NULL,
                    event_index INTEGER NOT NULL,
                    payload_json TEXT NOT NULL,
                    PRIMARY KEY (ledger, tx_hash, event_index)
                )
                """
            )
            connection.execute(
                "INSERT OR IGNORE INTO indexer_state VALUES (1, ?)",
                (initial_cursor,),
            )
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    @property
    def cursor_ledger(self) -> int:
        connection = self._connect()
        try:
            row = connection.execute(
                "SELECT cursor_ledger FROM indexer_state WHERE singleton = 1"
            ).fetchone()
        finally:
            connection.close()
        if row is None:
            raise RuntimeError("Indexer cursor state is missing")
        return int(row[0])

    def _inc_counter(
        self, name: str, labels: Mapping[str, str] | None = None, amount: int = 1
    ) -> None:
        if self.metrics is not None and amount:
            self.metrics.inc_counter(name, labels, amount)

    def _set_gauge(
        self, name: str, value: float, labels: Mapping[str, str] | None = None
    ) -> None:
        if self.metrics is not None:
            self.metrics.set_gauge(name, value, labels)

    @staticmethod
    def _validate_event(event: IndexerEvent, start: int, end: int) -> None:
        if (
            not isinstance(event.ledger, int)
            or isinstance(event.ledger, bool)
            or event.ledger < start
            or event.ledger > end
        ):
            raise ValueError("RPC returned an event outside the requested ledger range")
        if not event.tx_hash or not isinstance(event.tx_hash, str):
            raise ValueError("event tx_hash must be a non-empty string")
        if (
            not isinstance(event.event_index, int)
            or isinstance(event.event_index, bool)
            or event.event_index < 0
        ):
            raise ValueError("event_index must be a non-negative integer")
        if not isinstance(event.payload, Mapping):
            raise ValueError("event payload must be a mapping")

    @staticmethod
    def _normalize_ranges(
        ranges: Sequence[tuple[int, int]], start: int, end: int
    ) -> list[tuple[int, int]]:
        normalized = []
        for item in ranges:
            if (
                not isinstance(item, (tuple, list))
                or len(item) != 2
                or any(not isinstance(value, int) or isinstance(value, bool) for value in item)
            ):
                raise ValueError("RPC ledger ranges must be inclusive integer pairs")
            range_start, range_end = item
            if range_start < start or range_end > end or range_start > range_end:
                raise ValueError("RPC returned an invalid ledger range")
            normalized.append((range_start, range_end))

        merged: list[tuple[int, int]] = []
        for range_start, range_end in sorted(normalized):
            if merged and range_start <= merged[-1][1] + 1:
                merged[-1] = (merged[-1][0], max(merged[-1][1], range_end))
            else:
                merged.append((range_start, range_end))
        return merged

    @staticmethod
    def _find_gaps(
        start: int, end: int, ranges: Sequence[tuple[int, int]]
    ) -> list[tuple[int, int]]:
        gaps = []
        next_ledger = start
        for range_start, range_end in ranges:
            if range_start > next_ledger:
                gaps.append((next_ledger, range_start - 1))
            next_ledger = max(next_ledger, range_end + 1)
        if next_ledger <= end:
            gaps.append((next_ledger, end))
        return gaps

    def ingest_batch(
        self,
        start_ledger: int,
        end_ledger: int,
        events: Sequence[IndexerEvent],
    ) -> int:
        """Apply one contiguous ledger batch; return newly applied event count."""
        if start_ledger < 1 or end_ledger < start_ledger:
            raise ValueError("invalid batch ledger range")
        for event in events:
            self._validate_event(event, start_ledger, end_ledger)

        connection = self._connect()
        applied = 0
        duplicate = 0
        try:
            connection.execute("BEGIN IMMEDIATE")
            current_cursor = int(
                connection.execute(
                    "SELECT cursor_ledger FROM indexer_state WHERE singleton = 1"
                ).fetchone()[0]
            )
            if start_ledger > current_cursor + 1:
                raise LedgerGapError(
                    f"batch begins at ledger {start_ledger}; expected at most "
                    f"{current_cursor + 1}"
                )

            for event in events:
                payload_json = json.dumps(
                    event.payload, sort_keys=True, separators=(",", ":")
                )
                inserted = connection.execute(
                    """
                    INSERT OR IGNORE INTO applied_events
                        (ledger, tx_hash, event_index, payload_json)
                    VALUES (?, ?, ?, ?)
                    """,
                    event.idempotency_key + (payload_json,),
                ).rowcount
                if inserted:
                    self.apply_event(connection, event)
                    applied += 1
                else:
                    duplicate += 1

            connection.execute(
                """
                UPDATE indexer_state
                SET cursor_ledger = MAX(cursor_ledger, ?)
                WHERE singleton = 1
                """,
                (end_ledger,),
            )
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

        new_cursor = self.cursor_ledger
        self._set_gauge("karis_indexer_cursor_ledger", new_cursor)
        self._inc_counter(
            "karis_indexer_ingestion_events_total", {"outcome": "applied"}, applied
        )
        self._inc_counter(
            "karis_indexer_ingestion_events_total", {"outcome": "dropped"}, duplicate
        )
        self._inc_counter("karis_indexer_dedupe_drops_total", amount=duplicate)
        LOGGER.info(
            "Indexer batch committed",
            extra={
                "start_ledger": start_ledger,
                "end_ledger": end_ledger,
                "applied_events": applied,
                "duplicate_events": duplicate,
                "cursor_ledger": new_cursor,
            },
        )
        return applied

    def sync_once(self, rpc: LedgerRpc) -> int:
        """Catch up to the RPC chainhead, backfilling incomplete ledger ranges."""
        cursor = self.cursor_ledger
        chainhead = rpc.get_latest_ledger()
        if not isinstance(chainhead, int) or isinstance(chainhead, bool) or chainhead < 0:
            raise ValueError("RPC latest ledger must be a non-negative integer")
        if chainhead < cursor:
            raise ValueError(
                f"RPC chainhead {chainhead} is behind durable cursor {cursor}"
            )
        self._set_gauge("karis_indexer_chainhead_ledger", chainhead)
        self._set_gauge("karis_indexer_cursor_lag_ledgers", chainhead - cursor)

        start_ledger = cursor + 1
        if start_ledger > chainhead:
            self._set_gauge("karis_indexer_backfill_mode", 0)
            return 0

        live_ranges = self._normalize_ranges(
            rpc.get_ledger_ranges(start_ledger, chainhead),
            start_ledger,
            chainhead,
        )
        gaps = self._find_gaps(start_ledger, chainhead, live_ranges)
        is_backfill = bool(gaps)

        if is_backfill:
            self._set_gauge("karis_indexer_backfill_mode", 1)
            self._set_gauge("karis_indexer_backfill_progress_ledger", start_ledger - 1)
            self._inc_counter("karis_indexer_backfill_runs_total", {"outcome": "started"})
            LOGGER.warning(
                "Indexer entering backfill mode: cursor=%s chainhead=%s missing=%s",
                cursor,
                chainhead,
                gaps,
                extra={
                    "cursor_ledger": cursor,
                    "chainhead_ledger": chainhead,
                    "missing_ranges": gaps,
                },
            )
            completed = False
            try:
                recovered_ranges = list(live_ranges)
                for gap_start, gap_end in gaps:
                    backfill_ranges = self._normalize_ranges(
                        rpc.get_ledger_ranges(
                            gap_start, gap_end, backfill=True
                        ),
                        gap_start,
                        gap_end,
                    )
                    recovered_ranges.extend(backfill_ranges)
                    progress = max(
                        (range_end for _, range_end in backfill_ranges),
                        default=gap_start - 1,
                    )
                    self._set_gauge(
                        "karis_indexer_backfill_progress_ledger", progress
                    )
                    LOGGER.info(
                        "Indexer backfill progress: requested=%s-%s covered_through=%s",
                        gap_start,
                        gap_end,
                        progress,
                        extra={
                            "requested_from_ledger": gap_start,
                            "requested_to_ledger": gap_end,
                            "covered_through_ledger": progress,
                        },
                    )

                recovered_ranges = self._normalize_ranges(
                    recovered_ranges, start_ledger, chainhead
                )
                remaining_gaps = self._find_gaps(
                    start_ledger, chainhead, recovered_ranges
                )
                if remaining_gaps:
                    raise LedgerGapError(
                        f"RPC backfill did not cover ledger ranges {remaining_gaps}"
                    )

                events = rpc.get_events(start_ledger, chainhead)
                applied = self.ingest_batch(start_ledger, chainhead, events)
                self._set_gauge("karis_indexer_cursor_lag_ledgers", 0)
                self._inc_counter(
                    "karis_indexer_backfill_events_total",
                    {"outcome": "applied"},
                    applied,
                )
                self._inc_counter(
                    "karis_indexer_backfill_events_total",
                    {"outcome": "dropped"},
                    len(events) - applied,
                )
                completed = True
                self._inc_counter(
                    "karis_indexer_backfill_runs_total", {"outcome": "completed"}
                )
                LOGGER.info(
                    "Indexer backfill completed: from=%s to=%s applied_events=%s",
                    start_ledger,
                    chainhead,
                    applied,
                    extra={
                        "from_ledger": start_ledger,
                        "to_ledger": chainhead,
                        "applied_events": applied,
                    },
                )
                return applied
            finally:
                if not completed:
                    self._inc_counter(
                        "karis_indexer_backfill_runs_total", {"outcome": "failed"}
                    )
                    LOGGER.error(
                        "Indexer backfill failed; durable cursor %s was not advanced",
                        self.cursor_ledger,
                        extra={"cursor_ledger": self.cursor_ledger},
                    )
                else:
                    self._set_gauge("karis_indexer_backfill_mode", 0)

        events = rpc.get_events(start_ledger, chainhead)
        applied = self.ingest_batch(start_ledger, chainhead, events)
        self._set_gauge("karis_indexer_cursor_lag_ledgers", 0)
        return applied
