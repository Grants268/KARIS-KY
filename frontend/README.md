# Frontend

The frontend is a small, dependency-free single-page app (`app.js`) that renders escrow data served by `backend/server.py` through the typed SDK client in `sdk-ts/src/client.ts`.

## Data layer

All reads go through the data layer in `frontend/data-layer.js`. Views must not call `fetch` (or the SDK client) directly; they consume the state components described below, which are fed by the data layer. The layer provides:

- **Typed read wrappers** — thin, SDK-backed functions (e.g. `getPositions`, `getTierTable`, `getAggregates`) that return typed results and never throw for expected HTTP/network failures; they resolve to a result object carrying `data`, `error`, and `stale` flags.
- **Per-class freshness policy** — every read belongs to a *read class* with its own TTL (see table below).
- **Request de-duplication (coalescing)** — concurrent reads for the same class + key share a single in-flight request; the promise is reused until it settles, then cleared.
- **Cache-header respect** — when the backend sends `Cache-Control` (e.g. `max-age=…`, `no-store`) or `ETag`/`Age`, the layer honours it: `no-store` disables caching for that response, `max-age` overrides the class TTL (clamped to the class maximum), and `ETag` enables conditional revalidation.
- **Stale-while-error** — if a refresh fails but a previous value is cached, the layer returns the cached value with `stale: true` instead of an error, so the UI can keep rendering prior data with a staleness indicator.

### Freshness policy classes

| Class | Examples | TTL | Max TTL (cache-header clamp) | Rationale |
| --- | --- | --- | --- | --- |
| `positions` | escrow positions, balances, per-position status | 2 s | 5 s | Must be near-real-time; users act on these values. |
| `tiers` | tier tables, fee schedules, static config | ∞ (immutable post-init) | ∞ | Immutable after initialization; fetched once and reused for the session. |
| `aggregates` | totals, counts, rollups, dashboards | 15 s | 60 s | Tolerates seconds of lag; cheap to recompute server-side. |

TTLs are enforced with fake timers in `frontend/app.test.js`; changing a value here requires updating the policy test.

### De-duplication

- Key = `class + ":" + requestKey` (e.g. `positions:0xabc`).
- If a request for the same key is in flight, the caller receives the same promise; no second network call is made.
- Once settled (success or failure), the in-flight entry is removed so the next read after TTL expiry issues a fresh request.
- De-duplication applies across views: two views requesting the same positions key at the same time trigger one fetch.

### Cache headers

- `Cache-Control: no-store` → response is not cached; next read refetches.
- `Cache-Control: max-age=N` → effective TTL is `min(N, class max TTL)`.
- `ETag` → subsequent refreshes send `If-None-Match`; `304` refreshes the TTL without replacing data.
- `Age` → subtracted from the effective TTL so already-aged responses expire sooner.
- Absent headers → the class TTL from the table applies.

### Stale-while-error

When a refresh fails (network error, 5xx, timeout) and a cached value exists for the key:

1. The layer resolves with the cached value and `stale: true`.
2. The UI renders the data normally plus a staleness indicator (see `StaleBadge`).
3. The error is surfaced non-destructively (e.g. a retry affordance) rather than replacing the view with an error state.

If no cached value exists, the layer resolves with `error` set and the view shows the error state.

## State components

Views render one of four states via the shared components in `frontend/components/state.js`:

| Component | When |
| --- | --- |
| `LoadingState` | No data yet and a request is in flight. |
| `ErrorState` | Request failed and no cached data is available; includes a retry action. |
| `EmptyState` | Request succeeded but returned an empty collection. |
| `SuccessState` | Request succeeded (or stale data is available); renders children, plus `StaleBadge` when `stale: true`. |

Transitions (`loading → success`, `loading → error`, `success → stale-on-error → success`, `success → empty`) are asserted in `frontend/app.test.js`.

## Out of scope

Offline-first storage (persistent caches, background sync) is intentionally not implemented.