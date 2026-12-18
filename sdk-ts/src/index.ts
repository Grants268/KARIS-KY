// karis-ky Escrow SDK — Public API
//
// Re-exports all types, constants, the client class, and the event parser.

export {
  EscrowClient,
  ValidationError,
  type EscrowClientConfig,
  type SorobanRpcClient,
  type SorobanEventFilter,
  type SorobanEventQuery,
} from "./client";

export {
  filterFundingBatchForRetry,
  type FundingBatchEntry,
  type FundingBatchRetryState,
} from "./batch-retry";

export {
  computeProRataPayout,
  type ProRataPayoutInput,
  type ProRataPayoutResult,
} from "./pro-rata-payout";

export {
  EscrowStatus,
  ESCROW_STATUS_LABELS,
  EscrowErrorCode,
  ESCROW_ERROR_LABELS,
  ESCROW_ERROR_CATEGORIES,
  classifyError,
  toBaseUnits,
  fromBaseUnits,
  parseResult,
  HEALTH_CHECK_WARNINGS,
  HEALTH_CHECK_WARNING_LABELS,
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
  type EscrowTemplate,
  type InitParams,
  type MigrationPreflight,
  type MigrationRecommendation,
  type AdminRole,
  type SorobanResult,
  type AttestationBoundEvt,
  type EscrowEvent,
  type SorobanEventPage,
  type EscrowEventSubscriptionOptions,
  type CheckEscrowHealth,
  type EscrowHealth,
} from "./types";

export {
  parseEvent,
  type ParsedEscrowEvent,
  type EscrowInitializedEvent,
  type MaxUniqueInvestorsCapLoweredEvent,
  type EscrowFundedEvent,
  type EscrowSettledEvent,
  type MaturityUpdatedEvent,
  type AdminTransferredEvent,
  type AdminProposedEvent,
  type BeneficiaryRotatedEvent,
  type FundingTargetUpdatedEvent,
  type LegalHoldChangedEvent,
  type DisputePausedEvent,
  type DisputeResumedEvent,
  type LegalHoldProposedEvent,
  type CollateralRecordedEvent,
  type SmeWithdrewEvent,
  type InvestorPayoutClaimedEvent,
  type FundingCancelledEvent,
  type InvestorRefundedEvent,
  type TreasuryDustSweptEvent,
  type PrimaryAttestationBoundEvent,
  type AttestationBoundEvent,
  type AttestationDigestAppendedEvent,
  type AllowlistEnabledChangedEvent,
  type InvestorAllowlistChangedEvent,
  type UnknownEvent,
} from "./events";
