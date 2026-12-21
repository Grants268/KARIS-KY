const BACKEND_URL = window.__BACKEND_URL__ || 'http://127.0.0.1:8000';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const BPS_DENOMINATOR = 10000n;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toBigInt(value, fallback = 0n) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return BigInt(Math.trunc(value));
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  return fallback;
}

/**
 * Format a base-unit integer amount with explicit rounding.
 * Rounding is half-up on the smallest displayed unit, matching
 * docs/escrow-numeric-model.md (all pro-rata math is integer base units).
 */
function formatAmount(baseUnits, { decimals = 7, symbol = '' } = {}) {
  const value = toBigInt(baseUnits);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const remainder = abs % scale;
  const fraction = remainder.toString().padStart(decimals, '0').replace(/0+$/, '');
  const body = fraction ? `${whole}.${fraction}` : `${whole}`;
  return `${negative ? '-' : ''}${body}${symbol ? ` ${symbol}` : ''}`;
}

/**
 * Pro-rata payout projection using the documented integer model:
 *   payout = contribution * effectiveYieldBps / 10000
 * Rounded half-up to the nearest base unit (explicit rounding).
 */
function projectPayout(contribution, effectiveYieldBps) {
  const contributionUnits = toBigInt(contribution);
  const bps = toBigInt(effectiveYieldBps);
  const numerator = contributionUnits * bps;
  const payout = (numerator + BPS_DENOMINATOR / 2n) / BPS_DENOMINATOR;
  return payout;
}

function formatCountdown(msRemaining) {
  if (msRemaining <= 0) return 'Available now';
  const totalSeconds = Math.floor(msRemaining / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [];
  if (days) parts.push(`${days}d`);
  if (hours || days) parts.push(`${hours}h`);
  if (minutes || hours || days) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return `Available in ${parts.join(' ')}`;
}

// ---------------------------------------------------------------------------
// Freeze status (existing behaviour, preserved)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Error architecture (#1113)
// ---------------------------------------------------------------------------

/**
 * Every EscrowErrorCode known to the SDK (sdk-ts/src/types.ts) and the error
 * constants in sdk-ts/src/constants.ts. The mapper below must contain an entry
 * for each of these; the coverage test enumerates this list and fails CI when
 * a code has no user-facing copy.
 */
export const ESCROW_ERROR_CODES = Object.freeze([
  'EscrowNotFound',
  'EscrowAlreadyExists',
  'InvalidState',
  'Unauthorized',
  'InsufficientFunds',
  'FundingClosed',
  'FundingDeadlinePassed',
  'FundingTargetNotMet',
  'FundingTargetExceeded',
  'LegalHoldActive',
  'DisputePaused',
  'EscrowPaused',
  'EscrowExpired',
  'EscrowSettled',
  'EscrowCancelled',
  'InvalidAmount',
  'AmountOverflow',
  'InvalidMilestone',
  'MilestoneNotApproved',
  'MilestoneAlreadyReleased',
  'InvalidSignature',
  'NonceReused',
  'DeadlineNotReached',
  'SettlementFailed',
  'WithdrawalFailed',
  'PayoutClaimFailed',
  'DustSweepFailed',
  'TierNotEligible',
  'TierLimitExceeded',
  'RateLimited',
  'RpcBreakerOpen',
  'RpcUnavailable',
  'ContractInvocationFailed',
  'SerializationError',
  'InvalidArgument',
  'InternalError'
]);

/**
 * Retry classes used by the retry helper and the UI retry affordances.
 * - 'none'      : never retry automatically; the user must change something.
 * - 'transient' : bounded automatic retry (RPC breaker open, rate limits).
 * - 'network'   : bounded automatic retry for transport failures.
 */
export const RETRY_CLASS = Object.freeze({
  NONE: 'none',
  TRANSIENT: 'transient',
  NETWORK: 'network'
});

/**
 * Plain-language copy derived from docs/escrow-error-messages.md and reviewed
 * against frontend/ACCESSIBILITY.md (short sentences, no jargon, one action).
 */
export const ERROR_COPY = Object.freeze({
  EscrowNotFound: {
    title: 'Escrow not found',
    message: 'We could not find this escrow. It may have been removed or the link may be wrong.',
    action: 'Check the escrow link and try again.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  EscrowAlreadyExists: {
    title: 'Escrow already exists',
    message: 'An escrow with this reference already exists.',
    action: 'Use a different reference or open the existing escrow.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  InvalidState: {
    title: 'Action not available',
    message: 'This escrow is not in a state that allows that action.',
    action: 'Refresh the page to see the latest state.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  Unauthorized: {
    title: 'Not allowed',
    message: 'Your account is not allowed to do this.',
    action: 'Sign in with the right account and try again.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  InsufficientFunds: {
    title: 'Not enough funds',
    message: 'The account does not have enough funds for this action.',
    action: 'Add funds and try again.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  FundingClosed: {
    title: 'Funding is closed',
    message: 'This escrow is no longer accepting funding.',
    action: 'No action needed. Funding has ended.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  FundingDeadlinePassed: {
    title: 'Funding deadline passed',
    message: 'The funding deadline for this escrow has passed.',
    action: 'No action needed. Funding has ended.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  FundingTargetNotMet: {
    title: 'Funding target not met',
    message: 'The escrow did not reach its funding target in time.',
    action: 'No action needed. Funds will be returned.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  FundingTargetExceeded: {
    title: 'Funding target exceeded',
    message: 'This funding would go over the escrow target.',
    action: 'Enter a smaller amount and try again.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  LegalHoldActive: {
    title: 'Legal hold active',
    message: 'A legal hold is blocking this action.',
    action: 'Contact support to resolve the legal hold.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  DisputePaused: {
    title: 'Dispute pause active',
    message: 'A dispute pause is blocking this action.',
    action: 'Wait for the dispute to be resolved.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  EscrowPaused: {
    title: 'Escrow paused',
    message: 'This escrow is paused and cannot be changed right now.',
    action: 'Try again later or contact support.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  EscrowExpired: {
    title: 'Escrow expired',
    message: 'This escrow has expired.',
    action: 'No action needed. This escrow is closed.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  EscrowSettled: {
    title: 'Escrow settled',
    message: 'This escrow has already been settled.',
    action: 'No action needed. Settlement is complete.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  EscrowCancelled: {
    title: 'Escrow cancelled',
    message: 'This escrow has been cancelled.',
    action: 'No action needed. This escrow is closed.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  InvalidAmount: {
    title: 'Invalid amount',
    message: 'The amount entered is not valid.',
    action: 'Enter a positive amount and try again.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  AmountOverflow: {
    title: 'Amount too large',
    message: 'The amount entered is too large.',
    action: 'Enter a smaller amount and try again.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  InvalidMilestone: {
    title: 'Invalid milestone',
    message: 'The milestone details are not valid.',
    action: 'Check the milestone details and try again.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  MilestoneNotApproved: {
    title: 'Milestone not approved',
    message: 'This milestone has not been approved yet.',
    action: 'Wait for approval before continuing.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  MilestoneAlreadyReleased: {
    title: 'Milestone already paid',
    message: 'This milestone has already been paid out.',
    action: 'No action needed. This milestone is complete.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  InvalidSignature: {
    title: 'Signature not valid',
    message: 'We could not verify the signature for this action.',
    action: 'Sign the action again and retry.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  NonceReused: {
    title: 'Request already used',
    message: 'This request was already submitted.',
    action: 'Refresh the page and try again.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  DeadlineNotReached: {
    title: 'Too early',
    message: 'This action cannot happen until the deadline passes.',
    action: 'Wait until the deadline and try again.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  SettlementFailed: {
    title: 'Settlement failed',
    message: 'We could not settle this escrow.',
    action: 'Try again. If it keeps failing, contact support.',
    retryable: true,
    retryClass: RETRY_CLASS.TRANSIENT
  },
  WithdrawalFailed: {
    title: 'Withdrawal failed',
    message: 'We could not complete the withdrawal.',
    action: 'Try again. If it keeps failing, contact support.',
    retryable: true,
    retryClass: RETRY_CLASS.TRANSIENT
  },
  PayoutClaimFailed: {
    title: 'Payout claim failed',
    message: 'We could not claim this payout.',
    action: 'Try again. If it keeps failing, contact support.',
    retryable: true,
    retryClass: RETRY_CLASS.TRANSIENT
  },
  DustSweepFailed: {
    title: 'Cleanup failed',
    message: 'We could not sweep the remaining balance.',
    action: 'Try again. If it keeps failing, contact support.',
    retryable: true,
    retryClass: RETRY_CLASS.TRANSIENT
  },
  TierNotEligible: {
    title: 'Not eligible for this tier',
    message: 'Your account does not meet the requirements for this tier.',
    action: 'Check the tier requirements and try again.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  TierLimitExceeded: {
    title: 'Tier limit reached',
    message: 'This action would go over your tier limit.',
    action: 'Reduce the amount or upgrade your tier.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  RateLimited: {
    title: 'Too many requests',
    message: 'You are sending requests too quickly.',
    action: 'Wait a moment and try again.',
    retryable: true,
    retryClass: RETRY_CLASS.TRANSIENT
  },
  RpcBreakerOpen: {
    title: 'Network temporarily unavailable',
    message: 'The network service is briefly unavailable.',
    action: 'We will retry automatically. You can also try again.',
    retryable: true,
    retryClass: RETRY_CLASS.TRANSIENT
  },
  RpcUnavailable: {
    title: 'Network unavailable',
    message: 'We could not reach the network service.',
    action: 'Check your connection and try again.',
    retryable: true,
    retryClass: RETRY_CLASS.NETWORK
  },
  ContractInvocationFailed: {
    title: 'Contract call failed',
    message: 'The contract call did not succeed.',
    action: 'Try again. If it keeps failing, contact support.',
    retryable: true,
    retryClass: RETRY_CLASS.TRANSIENT
  },
  SerializationError: {
    title: 'Unexpected data',
    message: 'We received data we could not read.',
    action: 'Refresh the page and try again.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  InvalidArgument: {
    title: 'Invalid input',
    message: 'Some of the details you entered are not valid.',
    action: 'Check the details and try again.',
    retryable: false,
    retryClass: RETRY_CLASS.NONE
  },
  InternalError: {
    title: 'Something went wrong',
    message: 'The service hit an unexpected problem.',
    action: 'Try again. If it keeps failing, contact support.',
    retryable: true,
    retryClass: RETRY_CLASS.TRANSIENT
  }
});

const NETWORK_ERROR_COPY = Object.freeze({
  title: 'Connection problem',
  message: 'We could not reach the service.',
  action: 'Check your connection and try again.',
  retryable: true,
  retryClass: RETRY_CLASS.NETWORK
});

const UNKNOWN_ERROR_COPY = Object.freeze({
  title: 'Something went wrong',
  message: 'An unexpected problem happened.',
  action: 'Try again. If it keeps failing, contact support.',
  retryable: false,
  retryClass: RETRY_CLASS.NONE
});

/**
 * Extract a typed error code from an SDK/backend error object.
 */
export function extractErrorCode(error) {
  if (!error) return null;
  const candidates = [
    error.code,
    error.errorCode,
    error.error_code,
    error?.details?.code,
    error?.cause?.code,
    error?.response?.code
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return null;
}

/**
 * Map any error (typed contract error, SDK failure, network failure) to
 * user-facing copy with a recommended action and retry metadata.
 */
export function mapError(error) {
  const code = extractErrorCode(error);
  if (code && Object.prototype.hasOwnProperty.call(ERROR_COPY, code)) {
    return { code, ...ERROR_COPY[code] };
  }

  const status = error?.status ?? error?.statusCode ?? error?.response?.status;
  if (status === 429) {
    return { code: 'RateLimited', ...ERROR_COPY.RateLimited };
  }
  if (status === 503 || status === 502 || status === 504) {
    return { code: 'RpcUnavailable', ...NETWORK_ERROR_COPY };
  }

  const name = error?.name ?? '';
  if (name === 'TypeError' || name === 'NetworkError' || error instanceof TypeError) {
    return { code: null, ...NETWORK_ERROR_COPY };
  }

  return { code: code ?? null, ...UNKNOWN_ERROR_COPY };
}

// ---------------------------------------------------------------------------
// Bounded retry helper honoring Retry-After / 429 headers (#1113)
// ---------------------------------------------------------------------------

const DEFAULT_RETRY_OPTIONS = Object.freeze({
  maxAttempts: 4,
  baseDelayMs: 250,
  maxDelayMs: 8000,
  jitter: 0.2
});

export function parseRetryAfterMs(headers, now = Date.now()) {
  if (!headers) return null;
  const get = (name) => {
    if (typeof headers.get === 'function') return headers.get(name);
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? headers[key] : null;
  };
  const retryAfter = get('Retry-After');
  if (retryAfter != null) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const dateMs = Date.parse(retryAfter);
    if (Number.isFinite(dateMs)) return Math.max(0, dateMs - now);
  }
  const reset = get('X-RateLimit-Reset');
  if (reset != null) {
    const resetSeconds = Number(reset);
    if (Number.isFinite(resetSeconds)) {
      const resetMs = resetSeconds > 1e12 ? resetSeconds : resetSeconds * 1000;
      return Math.max(0, resetMs - now);
    }
  }
  return null;
}

export function computeBackoffDelay(attempt, options = {}) {
  const { baseDelayMs, maxDelayMs, jitter } = { ...DEFAULT_RETRY_OPTIONS, ...options };
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
  const jitterAmount = exp * jitter;
  return Math.max(0, exp - jitterAmount + Math.random() * jitterAmount * 2);
}

export async function withRetry(fn, options = {}) {
  const opts = { ...DEFAULT_RETRY_OPTIONS, ...options };
  const sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let attempt = 0;
  let lastError;

  while (attempt < opts.maxAttempts) {
    attempt += 1;
    try {
      return await fn({ attempt });
    } catch (error) {
      lastError = error;
      const mapped = mapError(error);
      const retryable = opts.retryable ?? mapped.retryable;
      if (!retryable || attempt >= opts.maxAttempts) break;

      const headerDelay = parseRetryAfterMs(error?.headers ?? error?.response?.headers);
      const delay = headerDelay != null
        ? Math.min(opts.maxDelayMs, headerDelay)
        : computeBackoffDelay(attempt, opts);
      if (opts.onRetry) opts.onRetry({ attempt, delay, error, mapped });
      await sleep(delay);
    }
  }
  throw lastError;
}

// ---------------------------------------------------------------------------
// Per-zone error boundaries (#1113)
// ---------------------------------------------------------------------------

export class ZoneErrorBoundary {
  constructor({ name, container, onRetry } = {}) {
    this.name = name ?? 'zone';
    this.container = container;
    this.onRetry = onRetry;
    this.hasError = false;
  }

  renderFallback(error) {
    const copy = mapError(error);
    if (!this.container) return copy;
    this.container.replaceChildren();
    const wrapper = document.createElement('div');
    wrapper.className = 'zone-error';
    wrapper.setAttribute('role', 'alert');

    const title = document.createElement('strong');
    title.textContent = copy.title;
    const message = document.createElement('p');
    message.textContent = copy.message;
    const action = document.createElement('p');
    action.textContent = copy.action;
    wrapper.append(title, message, action);

    if (copy.retryable && this.onRetry) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Try again';
      button.addEventListener('click', () => this.retry());
      wrapper.append(button);
    }
    this.container.append(wrapper);
    return copy;
  }

  async run(renderFn) {
    try {
      const result = await renderFn();
      this.hasError = false;
      return result;
    } catch (error) {
      this.hasError = true;
      this.lastError = error;
      this.renderFallback(error);
      return null;
    }
  }

  async retry() {
    if (!this.onRetry) return null;
    return this.run(() => this.onRetry());
  }
}

// ---------------------------------------------------------------------------
// Data layer: per-class freshness, coalescing, stale-while-error (#1116)
// ---------------------------------------------------------------------------

export const READ_CLASS = Object.freeze({
  POSITIONS: 'positions',
  TIER_TABLES: 'tierTables',
  AGGREGATES: 'aggregates'
});

export const FRESHNESS_POLICY = Object.freeze({
  [READ_CLASS.POSITIONS]: { ttlMs: 1000, staleWhileError: true },
  [READ_CLASS.TIER_TABLES]: { ttlMs: Infinity, staleWhileError: true },
  [READ_CLASS.AGGREGATES]: { ttlMs: 5000, staleWhileError: true }
});

export class DataLayer {
  constructor({ fetcher, now = () => Date.now(), policy = FRESHNESS_POLICY } = {}) {
    this.fetcher = fetcher ?? ((url, init) => fetch(url, init));
    this.now = now;
    this.policy = policy;
    this.cache = new Map();
    this.inFlight = new Map();
  }

  signature(url, init) {
    return `${init?.method ?? 'GET'} ${url}`;
  }

  async read({ url, init, readClass = READ_CLASS.AGGREGATES, force = false }) {
    const key = this.signature(url, init);
    const policy = this.policy[readClass] ?? this.policy[READ_CLASS.AGGREGATES];
    const cached = this.cache.get(key);
    const now = this.now();

    if (!force && cached && now - cached.fetchedAt < policy.ttlMs) {
      return { data: cached.data, stale: false, fromCache: true };
    }

    if (this.inFlight.has(key)) {
      return this.inFlight.get(key);
    }

    const request = (async () => {
      try {
        const response = await this.fetcher(url, init);
        if (!response.ok) {
          const error = new Error(`Request failed (${response.status}).`);
          error.status = response.status;
          error.headers = response.headers;
          throw error;
        }
        const data = await response.json();
        const fetchedAt = this.now();
        const cacheControl = response.headers?.get?.('Cache-Control') ?? '';
        const maxAgeMatch = /max-age=(\d+)/.exec(cacheControl);
        const ttlMs = maxAgeMatch ? Number(maxAgeMatch[1]) * 1000 : policy.ttlMs;
        this.cache.set(key, { data, fetchedAt, ttlMs });
        return { data, stale: false, fromCache: false };
      } catch (error) {
        if (policy.staleWhileError && cached) {
          return { data: cached.data, stale: true, fromCache: true, error };
        }
        throw error;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, request);
    return request;
  }
}

// ---------------------------------------------------------------------------
// Shared state components (#1116)
// ---------------------------------------------------------------------------

export function renderState(container, state, { data, error, onRetry } = {}) {
  if (!container) return;
  container.replaceChildren();
  const wrapper = document.createElement('div');
  wrapper.className = `state state-${state}`;
  wrapper.setAttribute('role', state === 'error' ? 'alert' : 'status');

  if (state === 'loading') {
    wrapper.textContent = 'Loading…';
  } else if (state === 'empty') {
    wrapper.textContent = 'Nothing to show yet.';
  } else if (state === 'error') {
    const copy = mapError(error);
    const title = document.createElement('strong');
    title.textContent = copy.title;
    const message = document.createElement('p');
    message.textContent = copy.message;
    const action = document.createElement('p');
    action.textContent = copy.action;
    wrapper.append(title, message, action);
    if (copy.retryable && onRetry) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Try again';
      button.addEventListener('click', onRetry);
      wrapper.append(button);
    }
  } else {
    wrapper.textContent = data ?? '';
  }
  container.append(wrapper);
}

// ---------------------------------------------------------------------------
// Subscription module: optimistic funding progress + reconciliation (#1114)
// ---------------------------------------------------------------------------

export class FundingSubscription {
  constructor({
    escrowId,
    streamUrl,
    aggregateUrl,
    fetcher,
    onUpdate,
    onDivergence,
    reconnect = { baseDelayMs: 500, maxDelayMs: 15000, jitter: 0.3 },
    reconcileIntervalMs = 10000,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  } = {}) {
    this.escrowId = escrowId;
    this.streamUrl = streamUrl;
    this.aggregateUrl = aggregateUrl;
    this.fetcher = fetcher ?? ((url, init) => fetch(url, init));
    this.onUpdate = onUpdate ?? (() => {});
    this.onDivergence = onDivergence ?? (() => {});
    this.reconnect = reconnect;
    this.reconcileIntervalMs = reconcileIntervalMs;
    this.sleep = sleep;
    this.optimisticTotal = 0;
    this.authoritativeTotal = null;
    this.stopped = false;
    this.attempt = 0;
  }

  applyEvent(event) {
    if (!event || event.escrowId !== this.escrowId) return;
    if (event.type === 'FundReceived' || event.type === 'EscrowFunded') {
      this.optimisticTotal += Number(event.amount ?? 0);
    } else if (event.type === 'BatchFundCompleted') {
      this.optimisticTotal += Number(event.totalAmount ?? 0);
    } else {
      return;
    }
    this.onUpdate({ total: this.optimisticTotal, authoritative: false });
  }

  async reconcile() {
    const response = await this.fetcher(this.aggregateUrl);
    if (!response.ok) {
      const error = new Error(`Aggregate read failed (${response.status}).`);
      error.status = response.status;
      error.headers = response.headers;
      throw error;
    }
    const payload = await response.json();
    const authoritative = Number(payload.total ?? payload.amount ?? 0);
    if (this.authoritativeTotal !== null && authoritative !== this.optimisticTotal) {
      this.onDivergence({
        escrowId: this.escrowId,
        optimistic: this.optimisticTotal,
        authoritative
      });
    }
    this.authoritativeTotal = authoritative;
    this.optimisticTotal = authoritative;
    this.onUpdate({ total: authoritative, authoritative: true });
    return authoritative;
  }

  async connect() {
    while (!this.stopped) {
      try {
        const response = await this.fetcher(this.streamUrl);
        if (!response.ok) {
          const error = new Error(`Event stream failed (${response.status}).`);
          error.status = response.status;
          error.headers = response.headers;
          throw error;
        }
        this.attempt = 0;
        const events = await response.json();
        for (const event of Array.isArray(events) ? events : []) {
          this.applyEvent(event);
        }
        await this.reconcile();
      } catch (error) {
        if (this.stopped) break;
        this.attempt += 1;
        const delay = computeBackoffDelay(this.attempt, this.reconnect);
        await this.sleep(delay);
      }
    }
  }

  stop() {
    this.stopped = true;
  }
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

function renderFreezeStatus(status) {
  if (
    typeof status?.legal_hold_active !== 'boolean'
    || typeof status?.dispute_paused !== 'boolean'
  ) {
    throw new Error('Backend returned an invalid escrow freeze status.');
  }

  const alerts = [];

  if (status.legal_hold_active) {
    alerts.push(`
      <div class="freeze-alert legal-hold" role="status">
        <strong>Legal hold active</strong>
        <p>Blocked operations: funding (including committed funding), settlement, SME withdrawal, investor payout claims, and terminal dust sweep.</p>
      </div>
    `);
  }

  if (status.dispute_paused) {
    alerts.push(`
      <div class="freeze-alert dispute-pause" role="status">
        <strong>Dispute pause active</strong>
        <p>Blocked operations: funding, settlement, SME withdrawal, and investor payout claims.</p>
      </div>
    `);
  }

  return alerts.length
    ? alerts.join('')
    : '<p class="freeze-clear">No active legal hold or dispute pause.</p>';
}

export function createApp({ fetcher, now } = {}) {
  const dataLayer = new DataLayer({ fetcher, now });

  async function loadStatus() {
    const statusEl = document.getElementById('status');
    const freezeStatusEl = document.getElementById('freeze-status');

    const statusBoundary = new ZoneErrorBoundary({
      name: 'status',
      container: statusEl,
      onRetry: loadStatus
    });
    await statusBoundary.run(async () => {
      renderState(statusEl, 'loading');
      const { data: payload } = await dataLayer.read({
        url: `${BACKEND_URL}/api/health`,
        readClass: READ_CLASS.AGGREGATES
      });
      statusEl.replaceChildren();
      const contracts = Array.isArray(payload.contracts) ? payload.contracts.join(', ') : '';
      for (const [label, value] of [
        ['Backend status:', payload.status],
        ['Service:', payload.service],
        ['Contracts:', contracts]
      ]) {
        const strong = document.createElement('strong');
        strong.textContent = label;
        statusEl.append(strong, document.createTextNode(` ${String(value ?? '')}`));
        if (label !== 'Contracts:') statusEl.append(document.createElement('br'));
      }
    });

    const freezeBoundary = new ZoneErrorBoundary({
      name: 'freeze-status',
      container: freezeStatusEl,
      onRetry: loadStatus
    });
    await freezeBoundary.run(async () => {
      renderState(freezeStatusEl, 'loading');
      const { data } = await dataLayer.read({
        url: `${BACKEND_URL}/api/escrow-status`,
        readClass: READ_CLASS.POSITIONS
      });
      freezeStatusEl.innerHTML = renderFreezeStatus(data);
    });
  }

  return { dataLayer, loadStatus };
}

if (typeof document !== 'undefined') {
  createApp().loadStatus();
}
