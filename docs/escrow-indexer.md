# Escrow Indexer Ops (Stellar/Soroban)

Minimal indexer strategy for `karis-ky_escrow`: what to subscribe to as events, what to poll as
state keys, and how to handle stale-RPC vs chainhead disagreement.

---

## 1) Minimal architecture

Use **both** channels:

- **Event stream (primary timeline):** subscribe to contract events for lifecycle transitions and
  append-only activity.
- **Storage reads (state truth):** poll selected read endpoints to reconcile derived state and
  recover from gaps/restarts.

Recommended split:

- **Subscribe** for write activity (funding, settle, admin/legal-hold controls, claims, attestation updates).
- **Poll** for canonical snapshots and optional/hint fields (`get_escrow`, `get_registry_ref`, etc.).

---

## 2) What to subscribe to (contract events)

Contract event names (`symbol_short`) emitted by `escrow/src/lib.rs`:

- `escrow_ii` - escrow initialized (payload includes `escrow`, `funding_token`, `treasury`, `registry`)
- `funded` - contribution recorded
- `escrow_sd` - settled
- `sme_wd` - SME withdraw
- `inv_claim` - investor payout claimed
- `dust_sw` - treasury dust sweep
- `legalhld` - legal hold changed
- `admin` - admin transferred
- `maturity` - maturity updated
- `fund_tgt` - funding target updated
- `coll_rec` - SME collateral commitment recorded
- `att_bind` - primary attestation hash bound
- `att_app` - attestation append-log updated
- `al_ena` - allowlist mode enabled/disabled
- `al_set` - investor allowlist membership set
- `inv_cap` - max unique investors cap lowered (admin, open state only)

See also: `docs/EVENT_SCHEMA.md`.

### RPC event filter baseline

- Filter by `contractId` = escrow contract id.
- Filter by topics where `topic[0]` is the event symbol above.
- Persist `(ledger, txHash, eventIndex)` as your idempotency cursor.

### Horizon/websocket note

If your stack uses Horizon streams/websocket wrappers, map them to Soroban contract event sources
for the same `contractId` and enforce the same idempotency key `(ledger, txHash, eventIndex)`.

---

## 3) What to poll (storage/read API)

Read endpoints and their backing keys (`docs/escrow-read-api.md`):

### Poll every cycle (canonical state)

- `get_escrow()` -> `DataKey::Escrow`
- `get_legal_hold()` -> `DataKey::LegalHold`
- `get_funding_close_snapshot()` -> `DataKey::FundingCloseSnapshot`
- `get_unique_funder_count()` -> `DataKey::UniqueFunderCount`
- `get_version()` -> `DataKey::Version`

### Poll on-demand (investor/account views)

- `get_contribution(investor)` -> `DataKey::InvestorContribution(investor)`
- `is_investor_claimed(investor)` -> `DataKey::InvestorClaimed(investor)`
- `get_investor_yield_bps(investor)` -> `DataKey::InvestorEffectiveYield(investor)` fallback to base
- `get_investor_claim_not_before(investor)` -> `DataKey::InvestorClaimNotBefore(investor)`

### Poll at startup + periodically (config/hints)

- `get_funding_token()` -> `DataKey::FundingToken` (immutable after init; also duplicated on `escrow_ii` for indexers)
- `get_treasury()` -> `DataKey::Treasury` (immutable after init; also on `escrow_ii`)
- `get_registry_ref()` -> `DataKey::RegistryRef` (optional hint only; also on `escrow_ii`)
- `get_min_contribution_floor()` -> `DataKey::MinContributionFloor`
- `get_max_unique_investors_cap()` -> `DataKey::MaxUniqueInvestorsCap`
- `get_primary_attestation_hash()` -> `DataKey::PrimaryAttestationHash`
- `get_attestation_append_log()` -> `DataKey::AttestationAppendLog`
- `get_sme_collateral_commitment()` -> `DataKey::SmeCollateralPledge`

---

## 4) Registry hint caveat (`get_registry_ref`)

`get_registry_ref()` is a discoverability hint, not authority:

- `None` is valid and operational.
- A non-`None` address does **not** prove membership or compliance by itself.
- If you need registry guarantees, call and verify that registry contract directly.

Do not treat `RegistryRef` as a trust anchor in risk engines without independent verification.

---

## 5) Failure modes: stale RPC vs chainhead

### Symptom A: event subscription lags chainhead

- **Observation:** latest closed ledger (network) is higher than event stream cursor.
- **Risk:** UI appears stale; lifecycle transitions (e.g., `settled`) are delayed.
- **Action:** keep event cursor, backfill missing ledger range, then resume live stream.

### Symptom B: storage read is behind while events are newer

- **Observation:** event indicates change, but `get_escrow()` still returns prior snapshot.
- **Risk:** temporary read-after-write inconsistency across providers.
- **Action:** gate reconciliation on ledger number; retry read against same-or-newer ledger.

### Symptom C: reorg/rollback window

- **Observation:** previously seen event disappears from canonical chain.
- **Risk:** derived tables contain orphaned transitions.
- **Action:** store ledger/tx/event provenance; support rollback of non-finalized ledgers and replay.

### Symptom D: provider disagreement (RPC A vs RPC B)

- **Observation:** different latest ledgers or inconsistent event availability.
- **Risk:** duplicated or missing state transitions.
- **Action:** prefer a single writer provider per environment, periodically cross-check, and use
  deterministic idempotency keys to avoid double application.

---

## 6) Recommended reconciliation loop

1. Read latest finalized/accepted ledger checkpoint.
2. Consume events from last stored cursor to checkpoint.
3. Apply event-driven projections idempotently.
4. Poll canonical read endpoints (`get_escrow`, hold, snapshot, version).
5. If projection != polled canonical state, mark drift and re-sync from last good ledger.

---

## 7) Contract schema-version guard

The backend must call `get_version()` at startup and refuse to index the contract
unless the returned schema version is within the supported range.

- **Supported schema range:** `7` through `7` (inclusive)
- **Default configuration:** `ESCROW_SUPPORTED_SCHEMA_MIN=7`
- **Maximum configuration:** `ESCROW_SUPPORTED_SCHEMA_MAX=7`

The supported range is intentionally narrow until every indexer read and state
projection is verified against a newer storage layout. Operators must not widen
the range to index an unknown schema. The guard fails before event subscription
or snapshot reads begin.

The offline snapshot tool applies the same guard in
[`backend/backup_escrow_state.py`](/workspaces/KARIS-KY/backend/backup_escrow_state.py).

---

## 8) Security notes for indexers

- Unsupported token economics (fee-on-transfer/rebasing/hook tokens) are out of scope for escrow
  accounting and are expected to fail closed at transfer balance checks in
  `escrow/src/external_calls.rs`.
- Indexers should surface these failures as integration alerts, not silently smooth them over.
- Treat attestation and collateral entries as metadata records unless/until on-chain enforcement is
  explicitly introduced by contract APIs.

---

## 9) Prometheus metrics (`/metrics`)

The backend exposes a dependency-light Prometheus text-format (v0.0.4) scrape endpoint at
`GET /metrics`. The registry is in-process and lock-protected; no external metrics stack is
required to serve it.

### Scrape configuration and auth classification

- **Path:** `/metrics` (GET only; other methods return `405`).
- **Auth classification:** `/metrics` is classified as an **unauthenticated operational
  endpoint**, alongside `/health`. It must never expose secrets, request bodies, or
  per-investor identifiers. If `METRICS_AUTH_TOKEN` is set, scrapers must send
  `Authorization: Bearer <token>`; unauthenticated scrapes then receive `401`.
- **Scrape interval:** 15s recommended (30s acceptable). All series are gauges/counters and are
  safe to scrape concurrently; histograms are cumulative.
- **Cardinality guard:** label values are bounded (`route`, `method`, `status_class`,
  `error_code`, `outcome`, `reason`). Never label by tx hash, ledger, investor address, or raw
  error strings.
- **Prometheus job example:**

```yaml
scrape_configs:
  - job_name: escrow-indexer
    metrics_path: /metrics
    scrape_interval: 15s
    static_configs:
      - targets: ["escrow-indexer:8080"]
    # Only when METRICS_AUTH_TOKEN is configured:
    # authorization:
    #   type: Bearer
    #   credentials_file: /etc/prometheus/metrics-token
```

### Ingestion metrics

| Metric | Type | Labels | Description |
| --- | --- | --- | --- |
| `escrow_indexer_events_applied_total` | counter | `event_type` | Events successfully applied to projections. |
| `escrow_indexer_events_dropped_total` | counter | `reason` | Events discarded (`dedupe`, `stale_cursor`, `schema_unsupported`, `decode_error`, `apply_error`). |
| `escrow_indexer_dedupe_drops_total` | counter | `event_type` | Events skipped because `(ledger, txHash, eventIndex)` was already applied. |
| `escrow_indexer_backfill_events_total` | counter | `outcome` | Events processed during gap backfill (`applied`, `dropped`). |
| `escrow_indexer_backfill_runs_total` | counter | `outcome` | Backfill runs started/finished (`started`, `completed`, `failed`). |
| `escrow_indexer_cursor_ledger` | gauge | — | Last applied ledger sequence (event cursor). |
| `escrow_indexer_chainhead_ledger` | gauge | — | Latest observed chainhead ledger. |
| `escrow_indexer_cursor_lag_ledgers` | gauge | — | `chainhead_ledger - cursor_ledger`; primary lag signal. |
| `escrow_indexer_reconcile_drift_total` | counter | `surface` | Projection vs polled canonical state mismatches (`escrow`, `legal_hold`, `snapshot`, `version`). |

### RPC wrapper metrics

| Metric | Type | Labels | Description |
| --- | --- | --- | --- |
| `escrow_rpc_requests_total` | counter | `method`, `outcome` | RPC calls by method and outcome (`ok`, `error`, `timeout`). |
| `escrow_rpc_retries_total` | counter | `method`, `reason` | Retry attempts (`timeout`, `rate_limited`, `provider_error`, `stale_ledger`). |
| `escrow_rpc_request_duration_seconds` | histogram | `method` | RPC latency histogram (buckets: 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10). |
| `escrow_rpc_breaker_state` | gauge | `provider` | Circuit breaker state: `0`=closed, `1`=half-open, `2`=open. |
| `escrow_rpc_breaker_transitions_total` | counter | `provider`, `to` | Breaker transitions (`closed`, `half_open`, `open`). |
| `escrow_rpc_provider_disagreement_total` | counter | `provider` | Reads where providers disagreed on ledger/state. |

### HTTP layer metrics

| Metric | Type | Labels | Description |
| --- | --- | --- | --- |
| `escrow_http_requests_total` | counter | `route`, `method`, `status_class` | Requests by normalized route, method, and status class (`2xx`, `4xx`, `5xx`). |
| `escrow_http_request_duration_seconds` | histogram | `route`, `method` | Request latency histogram (buckets: 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5). |
| `escrow_http_in_flight_requests` | gauge | — | Requests currently being served. |
| `escrow_http_errors_total` | counter | `route`, `status_class` | Non-2xx responses by route and class. |

`route` is the matched route template (e.g. `/escrow/{id}`), never the raw path, to keep
cardinality bounded.

### Contract error-code metrics

| Metric | Type | Labels | Description |
| --- | --- | --- | --- |
| `escrow_contract_errors_total` | counter | `route`, `error_code` | Contract error codes surfaced per route (e.g. `NotAuthorized`, `InvalidState`, `FundingClosed`). |
| `escrow_contract_error_rate` | gauge | `route` | Rolling error ratio per route over the last window (0..1). |

`error_code` is the normalized contract error variant name, not a free-form message.

### Health/alert bridge metrics

| Metric | Type | Labels | Description |
| --- | --- | --- | --- |
| `escrow_health_status` | gauge | `check` | Health check state: `0`=ok, `1`=warn, `2`=critical. |
| `escrow_alerts_emitted_total` | counter | `severity`, `rule` | Alert events emitted by the health-alert module. |

### Alert threshold mapping

Concrete thresholds used by the runbook (`docs/OPERATOR_RUNBOOK.md`) and
`docs/escrow-health-alerting.md`:

- **Cursor lag warning:** `escrow_indexer_cursor_lag_ledgers > 5` for 2m.
- **Cursor lag critical:** `escrow_indexer_cursor_lag_ledgers > 25` for 5m.
- **Breaker open:** `escrow_rpc_breaker_state == 2` for 1m.
- **RPC retry storm:** `rate(escrow_rpc_retries_total[5m]) > 1` per method.
- **Dedupe anomaly:** `rate(escrow_indexer_dedupe_drops_total[5m])` sustained above baseline.
- **HTTP 5xx:** `rate(escrow_http_requests_total{status_class="5xx"}[5m]) > 0`.
- **Contract error spike:** `rate(escrow_contract_errors_total[5m]) > 0.5` per route.
- **Reconcile drift:** `increase(escrow_indexer_reconcile_drift_total[10m]) > 0`.

A sample Grafana dashboard covering these series is committed at
`docs/grafana-escrow-indexer-dashboard.json`.

