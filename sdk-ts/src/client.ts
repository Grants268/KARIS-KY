// karis-ky Escrow SDK — Client Wrapper
//
// Provides a typed client for invoking the LiquifactEscrow Soroban contract.
// All numeric values use string representation for i128/u64/i64 precision.
//
// Schema version: 8
// Interface version: 1
//
// NOTE: The spec-derived method signatures and argument/result types in this
// file are generated from `sdk-ts/spec.json` by `scripts/generate_sdk_client.py`.
// Do not hand-edit the generated regions; regenerate with:
//   python3 scripts/generate_sdk_client.py
// Hand-written runtime logic (retries, events, delegation, validation) lives in
// separate modules and is imported below.

import {
  EscrowStatus,
  ESCROW_STATUS_LABELS,
  EscrowErrorCode,
  ESCROW_ERROR_LABELS,
  classifyError,
  type InvoiceEscrow,
  type YieldTier,
  type FundingCloseSnapshot,
  type SmeCollateralCommitment,
  type EscrowSummary,
  type InvestorCapStatus,
  type InvestorPosition,
  type InvestorFundingRecord,
  type EscrowSnapshot,
  type ErrorDiagnostic,
  type MigrationPreflight,
  type EscrowTemplate,
  type InitParams,
  type SorobanResult,
  type EscrowEvent,
  type SorobanEventPage,
  type EscrowEventSubscriptionOptions,
  type CheckEscrowHealth,
  type EscrowHealth,
  type ContractLimits,
  type EscrowHealthMetrics,
  type StateInconsistencyReport,
  SCHEMA_VERSION,
  CONTRACT_INTERFACE_VERSION,
  MAX_INVOICE_ID_STRING_LEN,
  MAX_DUST_SWEEP_AMOUNT,
  MAX_FUND_BATCH,
} from "./types";
import { computeProRataPayout } from "./payout";

// ---------------------------------------------------------------------------
// Contract spec (loaded at runtime or bundled)
// ---------------------------------------------------------------------------

interface ContractSpec {
  contract: { name: string; schema_version: number; interface_version: number };
  entrypoints: Array<{
    name: string;
    description: string;
    auth: string;
    params: Array<{ name: string; type: string; description: string }>;
    returns: { type: string; description: string };
  }>;
  read_only_entrypoints: Array<{
    name: string;
    description: string;
    params?: Array<{ name: string; type: string }>;
    returns: { type: string };
  }>;
  error_codes: { groups: Record<string, unknown>; codes: Record<string, string> };
}

// ---------------------------------------------------------------------------
// Client configuration
// ---------------------------------------------------------------------------

export interface EscrowClientConfig {
  /** Soroban RPC endpoint URL */
  rpcUrl: string;
  /** Stellar network passphrase */
  networkPassphrase: string;
  /** Optional — contract ID (C... address); can be set after construction */
  contractId?: string;
  /** Optional — contract spec; if not provided, fetches from the default CDN location */
  spec?: ContractSpec;
  /** Optional — spec URL to fetch at construction time */
  specUrl?: string;
}

/** Raised when an SDK method receives an invalid argument. */
export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

// ---------------------------------------------------------------------------
// Cursor pagination contract (investor history & aggregates)
// ---------------------------------------------------------------------------

/**
 * One page of investor funding history returned by the cursor pagination
 * contract.
 *
 * - `items` are ordered ascending by `(ledger_sequence, event_index, funding_index)`.
 * - `next_cursor` is an opaque token to pass verbatim to the next request, or
 *   `null` when `has_more` is `false`.
 */
export interface InvestorHistoryCursorPage {
  items: InvestorFundingRecord[];
  next_cursor: string | null;
  has_more: boolean;
}

/**
 * One page of an aggregate over investor funding history. Uses the same opaque
 * cursor encoding, ordering direction, tie-breakers, and concurrent-write
 * stability guarantees as {@link InvestorHistoryCursorPage}.
 */
export interface InvestorHistoryAggregatePage {
  items: InvestorFundingRecord[];
  next_cursor: string | null;
  has_more: boolean;
}

function assertValidInvoiceId(invoiceId: string): void {
  if (typeof invoiceId !== "string") {
    throw new ValidationError(
      `invoice_id must be a string of 1..=${MAX_INVOICE_ID_STRING_LEN} ASCII characters [A-Za-z0-9_]`,
    );
  }

  const utf8ByteLength = new TextEncoder().encode(invoiceId).length;
  if (invoiceId.length === 0 || utf8ByteLength > MAX_INVOICE_ID_STRING_LEN) {
    throw new ValidationError(
      `invoice_id must be 1..=${MAX_INVOICE_ID_STRING_LEN} ASCII characters [A-Za-z0-9_] and cannot exceed ${MAX_INVOICE_ID_STRING_LEN} bytes`,
    );
  }

  if (!/^[A-Za-z0-9_]+$/.test(invoiceId)) {
    throw new ValidationError(
      `invoice_id must use only ASCII letters, digits, and underscores; received: ${invoiceId}`,
    );
  }
}

// ---------------------------------------------------------------------------
// SorobanClient (lightweight wrapper interface)
// ---------------------------------------------------------------------------

/**
 * Minimum interface for a Soroban RPC client.
 * Adapters for @stellar/stellar-sdk or custom clients implement this.
 */
export interface SorobanRpcClient {
  /** Invoke a contract function with the given name and args. Returns raw result. */
  invoke(contractId: string, functionName: string, args: unknown[], source?: string): Promise<unknown>;
  /** Simulate (read-only) a contract function. Returns raw result. */
  simulate(contractId: string, functionName: string, args: unknown[]): Promise<unknown>;
  /** Fetch the current ledger info (timestamp, sequence). */
  getLedger(): Promise<{ timestamp: number; sequence: number }>;
  /** Fetch contract events using Soroban RPC getEvents semantics. */
  getEvents?(filter: SorobanEventFilter, options: SorobanEventQuery): Promise<SorobanEventPage>;
}

export interface SorobanEventFilter {
  type: "contract";
  contractIds: string[];
}

export interface SorobanEventQuery {
  startLedger?: number;
  cursor?: string;
  limit?: number;
}

// ---------------------------------------------------------------------------
// EscrowClient
// ---------------------------------------------------------------------------

/** Typed client for the karis-ky LiquifactEscrow contract. */
export class EscrowClient {
  private contractId: string;
  private rpc: SorobanRpcClient;
  private spec: ContractSpec | null = null;
  private specUrl: string;
  private _rpcUrl: string;
  private _networkPassphrase: string;

  constructor(config: EscrowClientConfig, rpcClient: SorobanRpcClient) {
    this._rpcUrl = config.rpcUrl;
    this._networkPassphrase = config.networkPassphrase;
    this.contractId = config.contractId || "";
    this.rpc = rpcClient;
    this.spec = config.spec || null;
    this.specUrl = config.specUrl || "https://spec.karis-ky.com/escrow/spec.json";
  }

  // ---- Spec loading ----

  /** Fetch the contract spec from the configured URL. */
  async loadSpec(url?: string): Promise<ContractSpec> {
    const target = url || this.specUrl;
    const response = await fetch(target);
    if (!response.ok) {
      throw new Error(`Failed to fetch contract spec from ${target}: ${response.status}`);
    }
    this.spec = (await response.json()) as ContractSpec;
    return this.spec;
  }

  /** Get the loaded spec, loading it if necessary. */
  async getSpec(): Promise<ContractSpec> {
    if (!this.spec) {
      await this.loadSpec();
    }
    return this.spec!;
  }

  /** Validate that the deployed contract's interface version matches the SDK. */
  async validateInterfaceVersion(): Promise<void> {
    const deployedVersion = await this.getInterfaceVersion();
    if (deployedVersion !== CONTRACT_INTERFACE_VERSION) {
      throw new Error(
        `Interface version mismatch: SDK compiled for v${CONTRACT_INTERFACE_VERSION}, ` +
        `contract deployed with v${deployedVersion}. Update your SDK or redeploy the contract.`,
      );
    }
  }

  // ---- Contract metadata ----

  getContractId(): string {
    return this.contractId;
  }

  setContractId(id: string): void {
    this.contractId = id;
  }

  getRpcUrl(): string {
    return this._rpcUrl;
  }

  getNetworkPassphrase(): string {
    return this._networkPassphrase;
  }

  // ---- Event streaming ----

  /**
   * Stream escrow lifecycle events by polling Soroban RPC getEvents.
   * The adapter owns XDR decoding; this method handles filtering, paging, and cancellation.
   */
  async *subscribeEscrowEvents(
    options: EscrowEventSubscriptionOptions = {},
  ): AsyncGenerator<EscrowEvent, void, undefined> {
    if (!this.rpc.getEvents) {
      throw new Error("The configured Soroban RPC client does not support getEvents");
    }

    const pollInterval = options.poll_interval_ms ?? 5_000;
    const limit = options.limit ?? 100;
    if (pollInterval < 0 || !Number.isFinite(pollInterval)) {
      throw new Error("poll_interval_ms must be a finite, non-negative number");
    }
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error("limit must be a positive integer");
    }

    let startLedger = options.start_ledger;
    let cursor = options.cursor;
    const eventNames = options.event_names ? new Set(options.event_names) : null;
    const filter: SorobanEventFilter = { type: "contract", contractIds: [this.contractId] };

    if (startLedger === undefined && cursor === undefined) {
      startLedger = (await this.rpc.getLedger()).sequence;
    }

    while (!options.signal?.aborted) {
      const query: SorobanEventQuery = { limit };
      if (cursor !== undefined) {
        query.cursor = cursor;
      } else if (startLedger !== undefined) {
        query.startLedger = startLedger;
      }
      const page = await this.rpc.getEvents(filter, query);
      if (options.signal?.aborted) {
        return;
      }
      const events = eventNames
        ? page.events.filter((event) => event.name !== undefined && eventNames.has(event.name))
        : page.events;

      for (const event of events) {
        yield event;
      }

      if (page.cursor) {
        cursor = page.cursor;
      } else {
        cursor = undefined;
        const lastLedger = page.events.at(-1)?.ledger;
        if (lastLedger !== undefined) {
          startLedger = lastLedger + 1;
        } else if (page.latest_ledger !== undefined) {
          startLedger = page.latest_ledger + 1;
        }
      }

      if (page.events.length === 0) {
        await waitForEventPoll(pollInterval, options.signal);
      }
    }
  }

  // ---- Read-only entrypoints ----

  async getEscrow(): Promise<InvoiceEscrow> {
    return this.simulate("get_escrow", []);
  }

  async getVersion(): Promise<number> {
    return this.simulate("get_version", []);
  }

  async getInterfaceVersion(): Promise<number> {
    return this.simulate("get_interface_version", []);
  }

  async getFundingToken(): Promise<string> {
    return this.simulate("get_funding_token", []);
  }

  async getTreasury(): Promise<string> {
    return this.simulate("get_treasury", []);
  }

  async getRegistryRef(): Promise<string | null> {
    return this.simulate("get_registry_ref", []);
  }

  async getPendingAdmin(): Promise<string | null> {
    return this.simulate("get_pending_admin", []);
  }

  async getLegalHold(): Promise<boolean> {
    return this.simulate("get_legal_hold", []);
  }

  async getLegalHoldStatus(): Promise<boolean> {
    return this.simulate("get_legal_hold_status", []);
  }

  async isDisputePauseActive(): Promise<boolean> {
    return this.simulate("is_dispute_pause_active", []);
  }

  async getContribution(investor: string): Promise<string> {
    return this.simulate("get_contribution", [investor]);
  }

  async computeInvestorPayout(investor: string): Promise<string> {
    return this.simulate("compute_investor_payout", [investor]);
  }

  async getDistributedPrincipal(): Promise<string> {
    return this.simulate("get_distributed_principal", []);
  }

  async getUniqueFunderCount(): Promise<number> {
    return this.simulate("get_unique_funder_count", []);
  }

  async getFundingCloseSnapshot(): Promise<FundingCloseSnapshot | null> {
    return this.simulate("get_funding_close_snapshot", []);
  }

  async getInvestorYieldBps(investor: string): Promise<string> {
    return this.simulate("get_investor_yield_bps", [investor]);
  }

  async getInvestorClaimNotBefore(investor: string): Promise<string> {
    return this.simulate("get_investor_claim_not_before", [investor]);
  }

  async isInvestorClaimed(investor: string): Promise<boolean> {
    return this.simulate("is_investor_claimed", [investor]);
  }

  async isInvestorRefunded(investor: string): Promise<boolean> {
    return this.simulate("is_investor_refunded", [investor]);
  }

  async getInvestorHistory(investor: string): Promise<InvestorFundingRecord[]> {
    return this.simulate("get_investor_history", [investor]);
  }

  /**
   * Legacy offset-based page of investor funding history.
   *
   * @deprecated Prefer {@link getInvestorHistoryCursorPage}, which is stable under
   * concurrent fundings. Offset pagination can skip or duplicate rows when new
   * records are appended between requests.
   */
  async getInvestorHistoryPage(
    investor: string,
    offset: number,
    limit: number,
  ): Promise<InvestorFundingRecord[]> {
    return this.simulate("get_investor_history_page", [investor, offset, limit]);
  }

  /**
   * Fetch one page of investor funding history using the stable cursor contract.
   *
   * ## Cursor contract
   *
   * - **Opaque token**: `cursor` is an opaque, URL-safe string. Clients MUST NOT
   *   parse, construct, or mutate it; its encoding is an implementation detail
   *   and may change without notice. Pass the `next_cursor` returned by the
   *   previous page verbatim, or `null`/`undefined` to start from the first page.
   * - **Encoding**: base64url (unpadded) of a versioned, length-prefixed binary
   *   payload. The payload is versioned so the backend can reject stale cursors
   *   with a validation error rather than silently returning wrong rows.
   * - **Ordering direction**: records are returned in **ascending** order of
   *   `(ledger_sequence, event_index, funding_index)` — i.e. oldest first, in the
   *   exact order the fundings were applied on-chain.
   * - **Tie-breakers**: `ledger_sequence` is the primary key; `event_index`
   *   breaks ties within the same ledger; `funding_index` (the investor's
   *   monotonically increasing per-investor record index) breaks any remaining
   *   ties. The tuple is unique, so pages never overlap.
   * - **Stability under concurrent writes**: the cursor encodes the last
   *   returned tuple, not an offset. New fundings appended after the cursor was
   *   issued are never skipped and never cause earlier rows to shift into a
   *   later page. Records are append-only, so previously returned rows are not
   *   reordered or removed.
   * - **Page shape**: `{ items, next_cursor, has_more }`. `next_cursor` is
   *   `null` when `has_more` is `false`. An empty `items` array with
   *   `has_more === false` means the history is exhausted.
   * - **Aggregate endpoints** (e.g. {@link getInvestorHistoryAggregate}) reuse
   *   the same cursor encoding, ordering, and tie-breaker conventions.
   *
   * @param investor Investor address whose history is being paged.
   * @param cursor Opaque cursor from a previous page, or `null` for the first page.
   * @param limit Maximum number of records to return (bounded by the contract).
   */
  async getInvestorHistoryCursorPage(
    investor: string,
    cursor: string | null,
    limit: number,
  ): Promise<InvestorHistoryCursorPage> {
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new ValidationError("limit must be a positive integer");
    }
    return this.simulate("get_investor_history_cursor_page", [investor, cursor, limit]);
  }

  /**
   * Fetch an aggregate over an investor's funding history using the same
   * cursor pagination conventions as {@link getInvestorHistoryCursorPage}.
   *
   * The cursor token is opaque and must be passed through verbatim; ordering is
   * ascending by `(ledger_sequence, event_index, funding_index)` with the same
   * tie-breakers and stability guarantees under concurrent writes.
   */
  async getInvestorHistoryAggregate(
    investor: string,
    cursor: string | null,
    limit: number,
  ): Promise<InvestorHistoryAggregatePage> {
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new ValidationError("limit must be a positive integer");
    }
    return this.simulate("get_investor_history_aggregate", [investor, cursor, limit]);
  }

  async getMinContributionFloor(): Promise<string> {
    return this.simulate("get_min_contribution_floor", []);
  }

  async getMaxUniqueInvestorsCap(): Promise<number | null> {
    return this.simulate("get_max_unique_investors_cap", []);
  }

  async getMaxPerInvestorCap(): Promise<string | null> {
    return this.simulate("get_max_per_investor_cap", []);
  }

  async getEscrowSummary(): Promise<EscrowSummary> {
    return this.simulate("get_escrow_summary", []);
  }

  /** Export the full escrow snapshot for disaster recovery or migration. */
  async exportState(): Promise<EscrowSnapshot> {
    return this.simulate("export_state", []);
  }

  /** Import a previously exported snapshot onto a fresh, uninitialized contract instance. */
  async importState(snapshot: EscrowSnapshot, source?: string): Promise<void> {
    return this.invoke("import_state", [snapshot], source);
  }

  async getSmeCollateralCommitment(): Promise<SmeCollateralCommitment | null> {
    return this.simulate("get_sme_collateral_commitment", []);
  }

  async getPrimaryAttestationHash(): Promise<string | null> {
    return this.simulate("get_primary_attestation_hash", []);
  }

  async getAttestationAppendLog(): Promise<string[]> {
    return this.simulate("get_attestation_append_log", []);
  }

  async getAttestationLog(): Promise<string[]> {
    return this.simulate("get_attestation_log", []);
  }

  async getTemplate(name: string): Promise<EscrowTemplate | null> {
    return this.simulate("get_template", [name]);
  }

  async hasMaturityLock(): Promise<boolean> {
    return this.simulate("has_maturity_lock", []);
  }

  /**
   * Perform a quick health check on the escrow.
   *
   * Returns a lightweight summary with warning type, funded ratio, and time-to-maturity.
   * Suitable for dashboard displays and monitoring UIs.
   *
   * @returns CheckEscrowHealth with warning_type, funded_ratio_bps, and time_to_maturity_secs.
   */
  async checkEscrowHealth(): Promise<CheckEscrowHealth> {
    return this.simulate("check_escrow_health", []);
  }

  /**
   * Get comprehensive escrow health diagnostic information.
   *
   * Returns full health details including warning type, funding ratio, maturity timeline,
   * status labels, and legal hold / maturity lock status. Suitable for detailed health
   * monitoring dashboards and operator UIs.
   *
   * @returns EscrowHealth with all diagnostic fields including warning_type, funded_ratio_bps,
   *          time_to_maturity_secs, status_label, is_maturity_locked, is_legal_held, and
   *          unique_funder_count.
   */
  async getEscrowHealth(): Promise<EscrowHealth> {
    return this.simulate("get_escrow_health", []);
  }

  /**
   * Get investor capacity status for this escrow.
   *
   * Returns a single-call answer to "can more investors contribute?" without requiring
   * client-side arithmetic on max_unique_investors_cap and unique_funder_count.
   *
   * @returns InvestorCapStatus with max, current, remaining, and is_full fields.
   *          When no cap is set, max is 2^32-1 and is_full is always false.
   */
  async getInvestorCapStatus(): Promise<InvestorCapStatus> {
    return this.simulate("get_investor_cap_status", []);
  }

  async getInvestorPosition(investor: string): Promise<InvestorPosition> {
    return this.simulate("get_investor_position", [investor]);
  }

  /**
   * Get comprehensive escrow health metrics for dashboard displays.
   *
   * Returns operational metrics including funding progress percentage, days to maturity,
   * unique investor count, average contribution size, and estimated yield payout.
   * Suitable for monitoring dashboards and analytics.
   *
   * @returns EscrowHealthMetrics with funding_progress_percent, days_to_maturity,
   *          unique_investor_count, average_contribution_size, and estimated_yield_payout.
   */
  async getEscrowHealthMetrics(): Promise<EscrowHealthMetrics> {
    return this.simulate("get_escrow_health_metrics", []);
  }

  /**
   * Detect state inconsistencies in the escrow storage.
   *
   * Runs a suite of invariant checks on the escrow state without modifying storage.
   * Returns a report with boolean flags indicating any violations. All false indicates
   * a valid state; any true flag signals a potential bug or corruption.
   *
   * Useful for health monitoring, audits, and debugging.
   *
   * @returns StateInconsistencyReport with boolean flags for each invariant violation.
   */
  async detectStateInconsistencies(): Promise<StateInconsistencyReport> {
    return this.simulate("detect_state_inconsistencies", []);
  }

  /**
   * Get the operational limits configured for this contract.
   *
   * Returns static limits on batch sizes, history entries, and other operational bounds.
   * Consumers can use these to validate requests before sending (e.g., batch sizes,
   * attestation append count, investor allowlist mutations).
   *
   * @returns ContractLimits with all operational limit constants.
   */
  async getLimits(): Promise<ContractLimits> {
    return this.simulate("get_limits", []);
  }

  // ---- State-mutating entrypoints ----

  /** Initialize escrow. One-shot; panics on duplicate. Auth: admin. */
  async init(params: InitParams, source?: string): Promise<InvoiceEscrow> {
    assertValidInvoiceId(params.invoice_id);

    const args = [
      params.admin,
      params.invoice_id,
      params.sme_address,
      params.amount,
      params.yield_bps,
      params.maturity,
      params.funding_token,
      params.registry,
      params.treasury,
      params.yield_tiers,
      params.min_contribution,
      params.max_unique_investors,
      params.max_per_investor,
      params.legal_hold_clear_delay,
      params.funding_deadline,
      params.max_funding_rate ?? null,
      params.yield_slippage_threshold,
      params.settlement_notifier_contract ?? null,
      params.kyc_provider_contract ?? null,
      params.admin_roles ?? null,
      params.reject_contract_admin ?? null,
    ];
    return this.invoke("init", args, source);
  }

  /** Initialize escrow with a distinct legal-hold guardian. Auth: admin. */
  async initWithGuardian(
    params: InitParams,
    guardian: string,
    source?: string,
  ): Promise<InvoiceEscrow> {
    assertValidInvoiceId(params.invoice_id);

    const args = [
      params.admin,
      guardian,
      params.invoice_id,
      params.sme_address,
      params.amount,
      params.yield_bps,
      params.maturity,
      params.funding_token,
      params.registry,
      params.treasury,
      params.yield_tiers,
      params.min_contribution,
      params.max_unique_investors,
      params.max_per_investor,
      params.legal_hold_clear_delay,
      params.funding_deadline,
      params.max_funding_rate ?? null,
      params.yield_slippage_threshold,
      params.settlement_notifier_contract ?? null,
      params.kyc_provider_contract ?? null,
      params.admin_roles ?? null,
      params.reject_contract_admin ?? null,
    ];
    return this.invoke("init_with_guardian", args, source);
  }

  /**
   * Fund escrow with base yield.
   * Auth: investor.
   * See [Fund Parameters Reference](../../../docs/escrow-fund-parameters.md#fund--simple-base-yield-deposit).
   */
  async fund(investor: string, amount: string, source?: string): Promise<InvoiceEscrow> {
    return this.invoke("fund", [investor, amount], source);
  }

  /**
   * First deposit with tiered yield commitment (single deposit per investor).
   * Auth: investor.
   * See [Fund Parameters Reference](../../../docs/escrow-fund-parameters.md#fund_with_commitment--first-deposit-tiered-yield).
   */
  async fundWithCommitment(
    investor: string,
    amount: string,
    committedLockSecs: string,
    source?: string,
  ): Promise<InvoiceEscrow> {
    return this.invoke("fund_with_commitment", [investor, amount, committedLockSecs], source);
  }

  /**
   * Canonical batch funding entrypoint: record multiple investor principals in a single call.
   * 
   * This is the **canonical** batch funding interface for multi-investor submissions.
   * All batch funding requests must use this method to prevent implementation drift.
   * 
   * @param entries Array of `[investor_address, amount_in_base_units]` tuples.
   *                 Must be non-empty and contain at most 50 entries.
   * @param source Optional source address for the transaction.
   * @returns Updated escrow state after all entries are applied.
   * @throws EscrowError::FundingBatchEmpty if entries is empty.
   * @throws EscrowError::FundingBatchTooLarge if entries.length > 50.
   * @throws Per-entry errors from fund() for validation failures.
   * 
   * Auth: Per-investor authorization required for each entry.
   */
  async fundBatch(
    entries: Array<[string, string]>,
    source?: string,
  ): Promise<InvoiceEscrow> {
    return this.invoke("batch_fund", [entries], source);
  }

  /**
   * Compute a pro-rata payout for an investor using floor-rounded bigint math.
   *
   * Ported from the deprecated `sdk/` package to preserve behavior and error
   * messages. All amounts are base-unit integer strings; the result is floored
   * to the nearest base unit.
   */
  computeProRataPayout(
    totalPayout: string,
    investorContribution: string,
    totalContributions: string,
  ): string {
    return computeProRataPayout(totalPayout, investorContribution, totalContributions);
  }

  /** Settle a funded escrow. Auth: sme_address. */
  async settle(source?: string): Promise<InvoiceEscrow> {
    return this.invoke("settle", [], source);
  }

  /** Withdraw liquidity (alternative terminal path). Auth: sme_address. */
  async withdraw(source?: string): Promise<InvoiceEscrow> {
    return this.invoke("withdraw", [], source);
  }

  /** Record a payout claim after settlement. Auth: investor. */
  async claimInvestorPayout(investor: string, source?: string): Promise<void> {
    return this.invoke("claim_investor_payout", [investor], source);
  }

  /** Claim an investor payout as the active delegate. Auth: delegate. */
  async claimPayoutAsDelegate(
    investor: string,
    delegate: string,
    source?: string,
  ): Promise<void> {
    return this.invoke("claim_payout_as_delegate", [investor, delegate], source);
  }

  /** Set or replace an investor's yield claim delegate. Auth: investor. */
  async setYieldClaimDelegate(
    investor: string,
    delegate: string,
    source?: string,
  ): Promise<void> {
    return this.invoke("set_yield_claim_delegate", [investor, delegate], source);
  }

  /** Revoke an investor's active yield claim delegate. Auth: investor. */
  async revokeYieldClaimDelegate(investor: string, source?: string): Promise<void> {
    return this.invoke("revoke_yield_claim_delegate", [investor], source);
  }

  /** Record payout claims for multiple investors. Auth: per-investor. */
  async batchClaimInvestorPayouts(investors: string[], source?: string): Promise<number> {
    if (investors.length === 0) {
      throw new Error("investors must not be empty");
    }
    return this.invoke("batch_claim_investor_payouts", [investors], source);
  }

  /** Cancel funding. Auth: admin. */
  async cancelFunding(source?: string): Promise<InvoiceEscrow> {
    return this.invoke("cancel_funding", [], source);
  }

  /** Refund principal after cancellation. Auth: investor. */
  async refund(investor: string, source?: string): Promise<void> {
    return this.invoke("refund", [investor], source);
  }

  /** Sweep terminal dust to treasury. Auth: treasury. */
  async sweepTerminalDust(amount: string, source?: string): Promise<string> {
    return this.invoke("sweep_terminal_dust", [amount], source);
  }

  /** Set or clear legal hold. Auth: admin. */
  async setLegalHold(active: boolean, reason: string, source?: string): Promise<void> {
    if (active && reason.trim().length === 0) {
      throw new Error("reason must be non-empty when legal hold is activated (active=true)");
    }
    return this.invoke("set_legal_hold", [active, reason], source);
  }

  /** Propose a legal hold for guardian confirmation. Auth: current admin. */
  async proposeLegalHold(admin: string, source?: string): Promise<void> {
    return this.invoke("propose_legal_hold", [admin], source);
  }

  /** Confirm a pending legal hold before its one-hour expiry. Auth: guardian. */
  async confirmLegalHold(guardian: string, source?: string): Promise<void> {
    return this.invoke("confirm_legal_hold", [guardian], source);
  }

  /** Clear legal hold (convenience wrapper). Auth: admin. */
  async clearLegalHold(source?: string): Promise<void> {
    return this.invoke("clear_legal_hold", [], source);
  }

  /** Request legal hold clear (starts two-phase delay). Auth: admin. */
  async requestClearLegalHold(source?: string): Promise<void> {
    return this.invoke("request_clear_legal_hold", [], source);
  }

  /** Update maturity timestamp. Auth: admin. Only in Open state. */
  async updateMaturity(newMaturity: string, source?: string): Promise<void> {
    return this.invoke("update_maturity", [newMaturity], source);
  }

  /** Update funding target. Auth: admin. Only in Open state. */
  async updateFundingTarget(newTarget: string, source?: string): Promise<void> {
    return this.invoke("update_funding_target", [newTarget], source);
  }

  /** Lower max unique investors cap. Auth: admin. Only in Open state. */
  async lowerMaxUniqueInvestors(newCap: number, source?: string): Promise<void> {
    return this.invoke("lower_max_unique_investors", [newCap], source);
  }

  /** Propose a new admin. Auth: current admin. */
  async proposeAdmin(newAdmin: string, source?: string): Promise<void> {
    return this.invoke("propose_admin", [newAdmin], source);
  }

  /** Accept admin role. Auth: pending admin. */
  async acceptAdmin(source?: string): Promise<void> {
    return this.invoke("accept_admin", [], source);
  }

  /**
   * Compare the stored schema version with the target before deciding whether to migrate.
   * A target defaults to this SDK's supported schema version.
   */
  async preflightMigration(targetVersion: number = SCHEMA_VERSION): Promise<MigrationPreflight> {
    const currentVersion = await this.getVersion();
    const recommendation =
      currentVersion < targetVersion
        ? "migration_recommended"
        : currentVersion === targetVersion
          ? "already_at_target"
          : "sdk_behind_contract";

    return { currentVersion, targetVersion, recommendation };
  }

  /** Migrate schema from the supplied version. Returns the resulting schema version. */
  async migrate(fromVersion: number, source?: string): Promise<number> {
    return this.invoke("migrate", [fromVersion], source);
  }

  /** Simulate a schema migration without submitting a transaction. */
  async dryRunMigrate(fromVersion: number): Promise<number> {
    return this.simulate("dry_run_migrate", [fromVersion]);
  }

  /** Batch set investor allowlist. Auth: admin. Max 32 per call. */
  async setInvestorsAllowlisted(investors: string[], allowed: boolean, source?: string): Promise<void> {
    return this.invoke("set_investors_allowlisted", [investors, allowed], source);
  }

  /** Toggle allowlist gate. Auth: admin. */
  async setAllowlistActive(active: boolean, source?: string): Promise<void> {
    return this.invoke("set_allowlist_active", [active], source);
  }

  /** Bind primary attestation hash. Auth: admin. Single-set. */
  async bindPrimaryAttestationHash(digest: string, source?: string): Promise<void> {
    return this.invoke("bind_primary_attestation_hash", [digest], source);
  }

  /** Append a 32-byte digest to the attestation log. Auth: admin. Max 32 entries. */
  async appendAttestationDigest(digest: Uint8Array, source?: string): Promise<void> {
    if (!(digest instanceof Uint8Array) || digest.byteLength !== 32) {
      throw new ValidationError("Attestation digest must be exactly 32 bytes");
    }
    return this.invoke("append_attestation_digest", [digest], source);
  }

  /** Revoke attestation at index. Auth: admin. */
  async revokeAttestationDigest(index: number, source?: string): Promise<void> {
    return this.invoke("revoke_attestation_digest", [index], source);
  }

  /** Record SME collateral metadata. Auth: sme_address. ⚠️ Metadata only — not proof of custody. */
  async recordSmeCollateralCommitment(asset: string, amount: string, source?: string): Promise<void> {
    return this.invoke("record_sme_collateral_commitment", [asset, amount], source);
  }

  /** Rotate beneficiary (SME) address. Auth: sme_address + admin. */
  async rotateBeneficiary(newSme: string, source?: string): Promise<void> {
    return this.invoke("rotate_beneficiary", [newSme], source);
  }

  /** Verify asset custody. Auth: admin. Returns discrepancy. */
  async verifyAssetCustody(source?: string): Promise<string> {
    return this.invoke("verify_asset_custody", [], source);
  }

  /** Initialize from a named template. Auth: admin. */
  async initFromTemplate(
    admin: string,
    templateName: string,
    invoiceId: string,
    smeAddress: string,
    amount: string,
    fundingToken: string,
    treasury: string,
    registry: string | null,
    source?: string,
  ): Promise<InvoiceEscrow> {
    assertValidInvoiceId(invoiceId);
    return this.invoke("init_from_template", [
      admin, templateName, invoiceId, smeAddress,
      amount, fundingToken, treasury, registry,
    ], source);
  }

  /** Register a custom template. Auth: admin. */
  async registerTemplate(name: string, template: EscrowTemplate, source?: string): Promise<void> {
    return this.invoke("register_template", [name, template], source);
  }

  // ---- Private helpers ----

  // BEGIN GENERATED: spec-derived dispatch helpers (scripts/generate_sdk_client.py)
  private async simulate<T>(fnName: string, args: unknown[]): Promise<T> {
    const raw = await this.rpc.simulate(this.contractId, fnName, args);
    return raw as T;
  }

  private async invoke<T>(fnName: string, args: unknown[], source?: string): Promise<T> {
    const raw = await this.rpc.invoke(this.contractId, fnName, args, source);
    return raw as T;
  }
  // END GENERATED: spec-derived dispatch helpers (scripts/generate_sdk_client.py)
}

function waitForEventPoll(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || delayMs === 0) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const timer = setTimeout(resolve, delayMs);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}
