# karis-ky Escrow Event Schema Reference

Authoritative event reference for indexers, analytics jobs, read API
projections, and audit tooling that consume events emitted by
`escrow/src/lib.rs`.

Related docs:

- `docs/escrow-events.md` provides the shorter consumer-facing overview.
- `docs/escrow-indexer.md` describes subscription, cursoring, and
  reconciliation.
- `docs/openapi.yaml` does not expose raw Soroban events; decoded events should
  feed the API projections for escrow status, funding, settlement, claims,
  holds, attestations, allowlist state, and refunds.

## Soroban Layout

Each event is defined with `#[contractevent]`. Per the
[Soroban SDK `contractevent` model](https://docs.rs/soroban-sdk/latest/soroban_sdk/attr.contractevent.html),
the emitted topic list contains:

1. A fixed topic generated from the Rust event struct name in snake case.
2. Every field marked with `#[topic]`, in struct field order.

Fields not marked with `#[topic]` are encoded in the event data payload. The
default `#[contractevent]` data format is a map keyed by field name. Indexers
should treat field order in this document as the canonical struct order from
`escrow/src/lib.rs`.

The `name` field is a `#[topic] Symbol` in every karis-ky event. It carries the
short routing symbol passed with `symbol_short!(...)`, such as `funded` or
`escrow_sd`.

## Event Catalog

The event catalog below lists 25 event structs.

| Rust event | `name` symbol | Entrypoint(s) |
|---|---:|---|
| `EscrowInitialized` | `escrow_ii` | `init` |
| `FundingDeadlineSet` | `fund_dl` | `init` |
| `MaxUniqueInvestorsCapLowered` | `inv_cap` | `lower_max_unique_investors` |
| `EscrowFunded` | `funded` | `fund`, `fund_with_commitment` |
| `EscrowSettled` | `escrow_sd` | `settle` |
| `MaturityUpdatedEvent` | `maturity` | `update_maturity` |
| `AdminTransferredEvent` | `admin` | `accept_admin` |
| `AdminProposedEvent` | `adm_prop` | `propose_admin`, `transfer_admin` |
| `BeneficiaryRotated` | `ben_rot` | `rotate_beneficiary` |
| `FundingTargetUpdated` | `fund_tgt` | `update_funding_target` |
| `LegalHoldChanged` | `legalhld` | `set_legal_hold`, `clear_legal_hold` |
| `DisputePausedEvt` | `disppause` | `pause_dispute` |
| `DisputeResumedEvt` | `disp_res` | `resume_dispute` |
| `LegalHoldProposed` | `lh_prop` | `propose_legal_hold` |
| `CollateralRecordedEvt` | `coll_rec` | `record_sme_collateral_commitment` |
| `SmeWithdrew` | `sme_wd` | `withdraw` |
| `InvestorPayoutClaimed` | `inv_claim` | `claim_investor_payout` |
| `FundingCancelled` | `fund_can` | `cancel_funding` |
| `InvestorRefundedEvt` | `refunded` | `refund` |
| `TreasuryDustSwept` | `dust_sw` | `sweep_terminal_dust` |
| `PrimaryAttestationBound` | `att_bind` | `bind_primary_attestation_hash` |
| `AttestationBoundEvt` | `att_bound` | `bind_primary_attestation_hash` |
| `AttestationDigestAppended` | `att_app` | `append_attestation_digest` |
| `AllowlistEnabledChanged` | `al_ena` | `set_allowlist_active` |
| `InvestorAllowlistChanged` | `al_set` | `set_investor_allowlisted`, `set_investors_allowlisted` |

## Complete Topic And Data Layout

### `EscrowInitialized`

Emitted after successful `init`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `escrow_initialized` |
| 1 | `name` | `Symbol` | `escrow_ii` |

Data:

| Field | Type |
|---|---|
| `escrow` | `InvoiceEscrow` |
| `funding_token` | `Address` |
| `treasury` | `Address` |
| `registry` | `Option<Address>` |
| `has_maturity_lock` | `bool` |

### `MaxUniqueInvestorsCapLowered`

Emitted after successful `lower_max_unique_investors`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `max_unique_investors_cap_lowered` |
| 1 | `name` | `Symbol` | `inv_cap` |
| 2 | `invoice_id` | `Symbol` | Escrow invoice id |

Data:

| Field | Type |
|---|---|
| `old_cap` | `u32` |
| `new_cap` | `u32` |

### `FundingDeadlineSet`

Emitted during `init` to capture the funding deadline (or absence thereof). Indexers
use this to track deadline changes without polling, enabling alerts on deadline updates.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `funding_deadline_set` |
| 1 | `name` | `Symbol` | `fund_dl` |
| 2 | `invoice_id` | `Symbol` | Escrow invoice id |

Data:

| Field | Type |
|---|---|
| `deadline` | `Option<u64>` |

**Semantics:** `deadline` is a ledger timestamp (Unix seconds). `None` indicates no funding deadline
was configured (funding remains open indefinitely). When `Some(ts)`, `ts` is the exclusive upper bound
for funding calls; attempting to `fund` after ledger timestamp `ts` fails with `EscrowError::FundingDeadlinePassed`.

### `EscrowFunded`

Emitted after successful `fund` or `fund_with_commitment`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `escrow_funded` |
| 1 | `name` | `Symbol` | `funded` |
| 2 | `invoice_id` | `Symbol` | Escrow invoice id |
| 3 | `investor` | `Address` | Funding investor |

Data:

| Field | Type |
|---|---|
| `amount` | `i128` |
| `funded_amount` | `i128` |
| `status` | `u32` |
| `investor_effective_yield_bps` | `i64` |

### `EscrowSettled`

Emitted after successful `settle`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `escrow_settled` |
| 1 | `name` | `Symbol` | `escrow_sd` |
| 2 | `invoice_id` | `Symbol` | Escrow invoice id |

Data:

| Field | Type |
|---|---|---|
| `funded_amount` | `i128` |
| `yield_bps` | `i64` |
| `maturity` | `u64` |
| `settled_at_ledger_timestamp` | `u64` |

### `MaturityUpdatedEvent`

Emitted after successful `update_maturity`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `maturity_updated_event` |
| 1 | `name` | `Symbol` | `maturity` |
| 2 | `invoice_id` | `Symbol` | Escrow invoice id |

Data:

| Field | Type |
|---|---|
| `old_maturity` | `u64` |
| `new_maturity` | `u64` |

### `AdminTransferredEvent`

Emitted after successful `accept_admin`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `admin_transferred_event` |
| 1 | `name` | `Symbol` | `admin` |
| 2 | `invoice_id` | `Symbol` | Escrow invoice id |

Data:

| Field | Type |
|---|---|
| `new_admin` | `Address` |

### `AdminProposedEvent`

Emitted after successful `propose_admin`. The deprecated `transfer_admin`
shim delegates to `propose_admin`, so it emits this event rather than
`AdminTransferredEvent`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `admin_proposed_event` |
| 1 | `name` | `Symbol` | `adm_prop` |
| 2 | `invoice_id` | `Symbol` | Escrow invoice id |

Data:

| Field | Type |
|---|---|
| `current_admin` | `Address` |
| `pending_admin` | `Address` |

### `BeneficiaryRotated`

Emitted after successful `rotate_beneficiary`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `beneficiary_rotated` |
| 1 | `name` | `Symbol` | `ben_rot` |
| 2 | `invoice_id` | `Symbol` | Escrow invoice id |

Data:

| Field | Type |
|---|---|
| `prior_sme` | `Address` |
| `new_sme` | `Address` |

### `FundingTargetUpdated`

Emitted after successful `update_funding_target`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `funding_target_updated` |
| 1 | `name` | `Symbol` | `fund_tgt` |
| 2 | `invoice_id` | `Symbol` | Escrow invoice id |

Data:

| Field | Type |
|---|---|
| `old_target` | `i128` |
| `new_target` | `i128` |

### `LegalHoldChanged`

Emitted after successful `set_legal_hold`; `clear_legal_hold` calls
`set_legal_hold(false)`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `legal_hold_changed` |
| 1 | `name` | `Symbol` | `legalhld` |
| 2 | `invoice_id` | `Symbol` | Escrow invoice id |

Data:

| Field | Type | Values |
|---|---|---|
| `active` | `u32` | `1` = enabled, `0` = cleared |

### `DisputePausedEvt`

Emitted after successful `pause_dispute`. Resumes are reported by
`DisputeResumedEvt` instead.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `dispute_paused_evt` |
| 1 | `name` | `Symbol` | `disppause` |
| 2 | `invoice_id` | `Symbol` | Escrow invoice id |

Data:

| Field | Type | Values |
|---|---|---|
| `ticket_id` | `String` | Dispute ticket reference |
| `action` | `u32` | `1` = paused |
| `paused_at` | `u64` | Ledger timestamp when pause began |
| `expires_at` | `u64` | Configured expiry timestamp |

### `DisputeResumedEvt`

Emitted after successful `resume_dispute`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `dispute_resumed_evt` |
| 1 | `name` | `Symbol` | `disp_res` |
| 2 | `invoice_id` | `Symbol` | Escrow invoice id |

Data:

| Field | Type | Values |
|---|---|---|
| `admin` | `Address` | Admin associated with the escrow |
| `resumed_by` | `DisputeResumedBy` | `Manual` or `AutoExpiry` |
| `ledger_timestamp` | `u64` | Timestamp when the resume event was emitted |

The first mutating operation to observe an expired pause emits this event with
`resumed_by = AutoExpiry`. Read-only pause checks do not emit lifecycle events.

### `LegalHoldProposed`

Emitted after the current admin proposes a legal hold that requires guardian
confirmation. The pending proposal expires one hour after its ledger timestamp.

| Field | Type |
|---|---|
| `admin` | `Address` |
| `expires_at` | `u64` |

### `CollateralRecordedEvt`

Emitted after successful `record_sme_collateral_commitment`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `collateral_recorded_evt` |
| 1 | `name` | `Symbol` | `coll_rec` |

Data:

| Field | Type |
|---|---|
| `invoice_id` | `Symbol` |
| `amount` | `i128` |
| `prior_amount` | `i128` |

Note: this event records SME-reported collateral metadata only. It is not proof
of custody, token movement, lien, or enforceable on-chain collateral.

### `SmeWithdrew`

Emitted after successful `withdraw`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `sme_withdrew` |
| 1 | `name` | `Symbol` | `sme_wd` |
| 2 | `invoice_id` | `Symbol` | Escrow invoice id |

Data:

| Field | Type |
|---|---|
| `amount` | `i128` |
| `recipient` | `Address` |

### `InvestorPayoutClaimed`

Emitted after the first successful `claim_investor_payout` for an investor.
Repeated claims by the same investor are idempotent no-ops and do not re-emit.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `investor_payout_claimed` |
| 1 | `name` | `Symbol` | `inv_claim` |
| 2 | `investor` | `Address` | Claiming investor |
| 3 | `invoice_id` | `Symbol` | Escrow invoice id |

Data: empty map; this struct has no non-topic fields.

### `FundingCancelled`

Emitted after successful `cancel_funding`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `funding_cancelled` |
| 1 | `name` | `Symbol` | `fund_can` |
| 2 | `invoice_id` | `Symbol` | Escrow invoice id |

Data:

| Field | Type |
|---|---|
| `funded_amount` | `i128` |

### `InvestorRefundedEvt`

Emitted after successful `refund`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `investor_refunded_evt` |
| 1 | `name` | `Symbol` | `refunded` |
| 2 | `investor` | `Address` | Refunded investor |
| 3 | `invoice_id` | `Symbol` | Escrow invoice id |

Data:

| Field | Type |
|---|---|
| `amount` | `i128` |

### `TreasuryDustSwept`

Emitted after successful `sweep_terminal_dust`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `treasury_dust_swept` |
| 1 | `name` | `Symbol` | `dust_sw` |

Data:

| Field | Type |
|---|---|
| `invoice_id` | `Symbol` |
| `token` | `Address` |
| `amount` | `i128` |

### `PrimaryAttestationBound`

Emitted after successful `bind_primary_attestation_hash`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `primary_attestation_bound` |
| 1 | `name` | `Symbol` | `att_bind` |

Data:

| Field | Type |
|---|---|
| `invoice_id` | `Symbol` |
| `digest` | `BytesN<32>` |

### `AttestationBoundEvt`

Emitted after successful `bind_primary_attestation_hash`, alongside the legacy
`PrimaryAttestationBound` event.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `attestation_bound_evt` |
| 1 | `name` | `Symbol` | `att_bound` |

Data:

| Field | Type |
|---|---|
| `hash` | `BytesN<32>` |
| `ledger_timestamp` | `u64` |

Represent `hash` as 64 hexadecimal characters and `ledger_timestamp` as a
decimal string in JSON. The timestamp is read from the ledger during binding.

### `AttestationDigestAppended`

Emitted after successful `append_attestation_digest`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `attestation_digest_appended` |
| 1 | `name` | `Symbol` | `att_app` |

Data:

| Field | Type |
|---|---|
| `invoice_id` | `Symbol` |
| `index` | `u32` |
| `digest` | `BytesN<32>` |

### `AllowlistEnabledChanged`

Emitted after successful `set_allowlist_active`.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `allowlist_enabled_changed` |
| 1 | `name` | `Symbol` | `al_ena` |

Data:

| Field | Type | Values |
|---|---|---|
| `invoice_id` | `Symbol` | Escrow invoice id |
| `active` | `u32` | `1` = enabled, `0` = disabled |

### `InvestorAllowlistChanged`

Emitted after successful `set_investor_allowlisted`. The batch entrypoint
`set_investors_allowlisted` emits one event per investor in input order.

Topics:

| Index | Field | Type | Value |
|---:|---|---|---|
| 0 | fixed event topic | `Symbol` | `investor_allowlist_changed` |
| 1 | `name` | `Symbol` | `al_set` |

Data:

| Field | Type | Values |
|---|---|---|
| `invoice_id` | `Symbol` | Escrow invoice id |
| `investor` | `Address` | Updated investor |
| `allowed` | `u32` | `1` = allowed, `0` = blocked |

## Nested Types

### `DisputeResumedBy`

| Variant | Meaning |
|---|---|
| `Manual` | Resume initiated through `resume_dispute` |
| `AutoExpiry` | Expired pause observed by a mutating operation |

### `InvoiceEscrow`

Used in `EscrowInitialized.escrow`.

| Field | Type |
|---|---|
| `invoice_id` | `Symbol` |
| `admin` | `Address` |
| `sme_address` | `Address` |
| `amount` | `i128` |
| `funding_target` | `i128` |
| `funded_amount` | `i128` |
| `yield_bps` | `i64` |
| `maturity` | `u64` |
| `status` | `u32` |

Status values:

| Value | Meaning |
|---:|---|
| 0 | Open |
| 1 | Funded |
| 2 | Settled |
| 3 | Withdrawn |
| 4 | Cancelled |

## Frontend Eventstream Contract

This section documents the contract between the backend event stream
(`backend/server.py`) and the frontend subscription module
(`frontend/app.js`, typed by `sdk-ts/src/events.ts`). It is the source of truth
for the live funding-progress feature (issue #1114). The transport is a
server-sent / chunked HTTP event stream; the WebSocket protocol is out of scope
and unchanged.

### Stream envelope

Every frame on the stream is a JSON object with the following shape:

| Field | Type | Description |
|---|---|---|
| `type` | `string` | Event type discriminator: `fund_received`, `escrow_funded`, `batch_fund_completed`, or `heartbeat` |
| `escrowId` | `string` | Escrow identifier the event applies to (absent on `heartbeat`) |
| `cursor` | `string` | Opaque monotonic cursor for this frame, formatted as `"<ledger>:<txHash>:<eventIndex>"` |
| `ledger` | `number` | Ledger sequence number the event was emitted in |
| `ledgerTimestamp` | `number` | Ledger close timestamp in Unix seconds |
| `payload` | `object` | Type-specific payload, described below |

`heartbeat` frames carry only `type` and `cursor` and exist to keep idle
connections alive; consumers must ignore them for state purposes.

### Event shapes

#### `fund_received`

Emitted when a single contribution is observed for an escrow. Maps to the
`FundReceived` SDK event.

| Payload field | Type | Description |
|---|---|---|
| `investor` | `string` | Investor address |
| `amount` | `string` | Contribution amount as a decimal string of `i128` base units |
| `fundedAmount` | `string` | Running funded total after this contribution, decimal string |
| `fundingTarget` | `string` | Escrow funding target, decimal string |

#### `escrow_funded`

Emitted when an escrow reaches its funding target. Maps to the contract's
`EscrowFunded` event (`name` symbol `funded`).

| Payload field | Type | Description |
|---|---|---|
| `investor` | `string` | Final funding investor address |
| `amount` | `string` | Final contribution amount, decimal string |
| `fundedAmount` | `string` | Authoritative funded total at funding completion |
| `status` | `number` | Escrow status code (`1` = Funded) |
| `investorEffectiveYieldBps` | `number` | Effective yield in basis points |

#### `batch_fund_completed`

Emitted once per batch funding call after all contributions in the batch have
been applied. Maps to the contract's `BatchFundCompleted` event.

| Payload field | Type | Description |
|---|---|---|
| `escrowId` | `string` | Escrow identifier (also present at envelope level) |
| `contributorCount` | `number` | Number of contributions applied in the batch |
| `totalAmount` | `string` | Sum of contributions in the batch, decimal string |
| `fundedAmount` | `string` | Running funded total after the batch, decimal string |

### Ordering guarantees

- Frames are delivered in non-decreasing `(ledger, txHash, eventIndex)` order
  as emitted by the chain. The backend does not reorder frames within a single
  connection.
- Delivery is **at-least-once**. Duplicate frames with an identical `cursor`
  may be delivered, especially after a reconnect. Consumers must deduplicate by
  `cursor` and treat re-delivery as a no-op.
- Cross-escrow ordering is not guaranteed to be meaningful; consumers must key
  optimistic state by `escrowId`.
- Out-of-order delivery can still occur across reconnects (a resumed stream may
  replay frames the client already applied, or a client may observe a newer
  authoritative read before a buffered event). Consumers must reconcile rather
  than assume monotonic arrival.
- `batch_fund_completed` is always emitted after the individual
  `fund_received` frames for the same batch on the same connection.

### Cursor and paging semantics

- Clients pass the last applied `cursor` as the `cursor` query parameter when
  opening or resuming a stream. The backend resumes strictly after that cursor.
- Omitting `cursor` starts from the current head (no historical replay).
- The cursor is opaque; clients must not parse or compare it lexicographically
  beyond equality checks for deduplication.
- The backend may cap replay depth; if the requested cursor is older than the
  retained window, the backend responds with `409` and the client must fall
  back to an authoritative aggregate read before resuming from the new head.

### Reconnect expectations

- The frontend subscription module reconnects with exponential backoff
  (base delay, jitter, and a maximum delay), resetting the backoff only after a
  connection has been healthy for a minimum interval.
- On reconnect, the client resumes from its last applied `cursor`. If the
  backend cannot honor the cursor (see above), the client performs an
  authoritative aggregate read and reconciles before resuming.
- Reconnect storms (repeated immediate disconnects) must not cause unbounded
  retries; the backoff schedule is tested with fake clocks.
- Periodic authoritative aggregate reads (bucket totals keyed by escrow id) are
  reconciled against optimistic state. Any divergence is logged and corrected
  to the authoritative value rather than silently accepted.

## Indexer Notes

- Prefer filtering by `contractId` plus `topic[1] == name` when routing by the
  karis-ky short event symbol. `topic[0]` is the generated Rust event-struct
  symbol.
- Use `(ledger, txHash, eventIndex)` as the idempotency cursor, as described in
  `docs/escrow-indexer.md`.
- Some useful correlation fields are data fields rather than topics:
  `CollateralRecordedEvt.invoice_id`, `TreasuryDustSwept.invoice_id`,
  `PrimaryAttestationBound.invoice_id`, `AttestationDigestAppended.invoice_id`,
  `AllowlistEnabledChanged.invoice_id`, and
  `InvestorAllowlistChanged.invoice_id`.
- Do not treat collateral or attestation events as proof of off-chain custody,
  KYC status, or legal enforceability. They are metadata/audit records emitted
  after the corresponding authenticated write succeeds.

## Security And State Invariants

- Events are emitted only after the entrypoint guard checks and storage writes
  in the successful path.
- Unauthorized calls, invalid zero/negative amounts, overflow paths,
  double-spend paths, legal-hold blocks, and invalid state-machine transitions
  fail before event emission.
- Investor claim and refund events are deduplicated by persistent markers or
  contribution zeroing before emission.
- Event emission is O(1) for all entrypoints except
  `set_investors_allowlisted`, which emits O(n) `InvestorAllowlistChanged`
  events for `n <= MAX_INVESTOR_ALLOWLIST_BATCH`.

## Changelog

| Date | Version | Change |
|---|---|---|
| 2026-03-23 | v0.1 | Initial event schema reference |
| 2026-05-27 | v0.2 | Added initialization references and investor-cap event notes |
| 2026-05-31 | v0.3 | Issue #272: replaced drifted reference with complete `#[contractevent]` topic and data layout from `escrow/src/lib.rs` |
| 2026-06-24 | v0.4 | Added `settled_at_ledger_timestamp` field to `EscrowSettled` event; added `is_settleable` view |
| 2026-07-01 | v0.5 | Issue #1114: documented frontend eventstream contract (event shapes, ordering, cursor/paging, reconnect expectations) |
