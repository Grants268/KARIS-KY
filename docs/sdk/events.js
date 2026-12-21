/**
 * karis-ky Escrow Event Parser
 *
 * Parses raw Soroban contract event envelopes into typed, named JS objects.
 *
 * Layout contract (from docs/EVENT_SCHEMA.md and escrow/src/lib.rs):
 *   topic[0] — fixed Symbol derived from the Rust struct name in snake_case
 *   topic[1] — `name` Symbol (the short routing symbol, e.g. "funded")
 *   topic[2+] — additional #[topic] fields, event-specific
 *   data     — map of non-topic fields (or null/empty map for no-data events)
 *
 * Unknown-topic policy (never throw on well-formed unknown topics):
 *   - An event whose topic[1] is not in KNOWN_EVENT_NAMES yields a
 *     { type: "unknown", name: <string>, raw: <envelope> } record. Callers
 *     should log a warning and continue; no exception is raised.
 *   - A well-formed envelope with a known name but structurally malformed data
 *     throws ParseError so the caller can quarantine that specific event.
 *   - A malformed envelope (topics not an array, or missing topic[1]) throws
 *     ParseError immediately regardless of name.
 *
 * Version note: envelope versioning is out of scope for this module (tracked
 * separately). Older-version payloads with unknown names follow the
 * unknown-topic policy above.
 */

"use strict";

// ---------------------------------------------------------------------------
// Error type
// ---------------------------------------------------------------------------

class ParseError extends Error {
  /**
   * @param {string} message
   * @param {{ name?: string, envelope?: unknown }} context
   */
  constructor(message, context = {}) {
    super(message);
    this.name = "ParseError";
    this.eventName = context.name ?? null;
    this.envelope = context.envelope ?? null;
  }
}

// ---------------------------------------------------------------------------
// Canonical event name set
//
// This is the single source of truth for which name symbols the SDK handles.
// It is derived from escrow/src/lib.rs (every symbol_short! passed as `name:`).
// When the contract adds an event, add its symbol here and add a parser case
// in PARSERS below; the coverage test will fail until both are done.
// ---------------------------------------------------------------------------

/** @type {ReadonlySet<string>} */
const KNOWN_EVENT_NAMES = new Set([
  "escrow_ii",   // EscrowInitialized
  "inv_cap",     // MaxUniqueInvestorsCapLowered
  "funded",      // EscrowFunded
  "part_set",    // EscrowPartialSettle
  "escrow_sd",   // EscrowSettled
  "maturity",    // MaturityUpdatedEvent
  "admin",       // AdminTransferredEvent
  "adm_prop",    // AdminProposedEvent
  "ben_rot",     // BeneficiaryRotated
  "fund_tgt",    // FundingTargetUpdated
  "legalhld",    // LegalHoldChanged
  "lh_req",      // LegalHoldClearRequested
  "coll_rec",    // CollateralRecordedEvt
  "sme_wd",      // SmeWithdrew
  "inv_claim",   // InvestorPayoutClaimed
  "fund_can",    // FundingCancelled
  "refunded",    // InvestorRefundedEvt
  "dust_sw",     // TreasuryDustSwept
  "att_bind",    // PrimaryAttestationBound
  "att_app",     // AttestationDigestAppended
  "att_rev",     // AttestationDigestRevoked
  "al_ena",      // AllowlistEnabledChanged
  "al_set",      // InvestorAllowlistChanged
  "upgrade",     // ContractUpgraded
]);

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Assert a required field exists in `data` and is not undefined.
 * @param {Record<string,unknown>} data
 * @param {string} field
 * @param {string} eventName
 */
function requireField(data, field, eventName) {
  if (data == null || !(field in data)) {
    throw new ParseError(
      `Event "${eventName}": missing required data field "${field}"`,
      { name: eventName }
    );
  }
  return data[field];
}

/**
 * Assert topics has at least `minLen` entries.
 * @param {unknown[]} topics
 * @param {number} minLen
 * @param {string} eventName
 */
function requireTopics(topics, minLen, eventName) {
  if (!Array.isArray(topics) || topics.length < minLen) {
    throw new ParseError(
      `Event "${eventName}": expected at least ${minLen} topic(s), got ${Array.isArray(topics) ? topics.length : "non-array"}`,
      { name: eventName }
    );
  }
}

// ---------------------------------------------------------------------------
// Per-event parsers
//
// Each parser receives (topics, data, envelope) and returns a typed object.
// topics[0] is the fixed struct symbol; topics[1] is `name`; topics[2+] are
// additional #[topic] fields.
//
// Parsers should validate structure and throw ParseError on bad shapes.
// ---------------------------------------------------------------------------

/** @type {Record<string, (topics: unknown[], data: Record<string,unknown>, envelope: unknown) => object>} */
const PARSERS = {
  // -------------------------------------------------------------------------
  escrow_ii(topics, data, _envelope) {
    const name = "escrow_ii";
    requireTopics(topics, 2, name);
    return {
      type: name,
      escrow: requireField(data, "escrow", name),
      funding_token: requireField(data, "funding_token", name),
      treasury: requireField(data, "treasury", name),
      registry: data["registry"] ?? null,
      has_maturity_lock: requireField(data, "has_maturity_lock", name),
    };
  },

  // -------------------------------------------------------------------------
  inv_cap(topics, data, _envelope) {
    const name = "inv_cap";
    requireTopics(topics, 3, name);
    return {
      type: name,
      invoice_id: topics[2],
      old_cap: requireField(data, "old_cap", name),
      new_cap: requireField(data, "new_cap", name),
    };
  },

  // -------------------------------------------------------------------------
  funded(topics, data, _envelope) {
    const name = "funded";
    requireTopics(topics, 4, name);
    return {
      type: name,
      invoice_id: topics[2],
      investor: topics[3],
      amount: requireField(data, "amount", name),
      funded_amount: requireField(data, "funded_amount", name),
      status: requireField(data, "status", name),
      investor_effective_yield_bps: requireField(data, "investor_effective_yield_bps", name),
      tier_lock_secs: requireField(data, "tier_lock_secs", name),
    };
  },

  // -------------------------------------------------------------------------
  part_set(topics, data, _envelope) {
    const name = "part_set";
    requireTopics(topics, 3, name);
    return {
      type: name,
      invoice_id: topics[2],
      funded_amount: requireField(data, "funded_amount", name),
    };
  },

  // -------------------------------------------------------------------------
  escrow_sd(topics, data, _envelope) {
    const name = "escrow_sd";
    requireTopics(topics, 3, name);
    return {
      type: name,
      invoice_id: topics[2],
      funded_amount: requireField(data, "funded_amount", name),
      yield_bps: requireField(data, "yield_bps", name),
      maturity: requireField(data, "maturity", name),
      settled_at_ledger_timestamp: requireField(data, "settled_at_ledger_timestamp", name),
    };
  },

  // -------------------------------------------------------------------------
  maturity(topics, data, _envelope) {
    const name = "maturity";
    requireTopics(topics, 3, name);
    return {
      type: name,
      invoice_id: topics[2],
      old_maturity: requireField(data, "old_maturity", name),
      new_maturity: requireField(data, "new_maturity", name),
    };
  },

  // -------------------------------------------------------------------------
  admin(topics, data, _envelope) {
    const name = "admin";
    requireTopics(topics, 3, name);
    return {
      type: name,
      invoice_id: topics[2],
      new_admin: requireField(data, "new_admin", name),
    };
  },

  // -------------------------------------------------------------------------
  adm_prop(topics, data, _envelope) {
    const name = "adm_prop";
    requireTopics(topics, 3, name);
    return {
      type: name,
      invoice_id: topics[2],
      current_admin: requireField(data, "current_admin", name),
      pending_admin: requireField(data, "pending_admin", name),
    };
  },

  // -------------------------------------------------------------------------
  ben_rot(topics, data, _envelope) {
    const name = "ben_rot";
    requireTopics(topics, 3, name);
    return {
      type: name,
      invoice_id: topics[2],
      prior_sme: requireField(data, "prior_sme", name),
      new_sme: requireField(data, "new_sme", name),
    };
  },

  // -------------------------------------------------------------------------
  fund_tgt(topics, data, _envelope) {
    const name = "fund_tgt";
    requireTopics(topics, 3, name);
    return {
      type: name,
      invoice_id: topics[2],
      old_target: requireField(data, "old_target", name),
      new_target: requireField(data, "new_target", name),
    };
  },

  // -------------------------------------------------------------------------
  legalhld(topics, data, _envelope) {
    const name = "legalhld";
    requireTopics(topics, 3, name);
    return {
      type: name,
      invoice_id: topics[2],
      active: requireField(data, "active", name),
    };
  },

  // -------------------------------------------------------------------------
  lh_req(topics, data, _envelope) {
    const name = "lh_req";
    requireTopics(topics, 3, name);
    return {
      type: name,
      invoice_id: topics[2],
      clearable_at: requireField(data, "clearable_at", name),
    };
  },

  // -------------------------------------------------------------------------
  coll_rec(topics, data, _envelope) {
    const name = "coll_rec";
    requireTopics(topics, 2, name);
    return {
      type: name,
      invoice_id: requireField(data, "invoice_id", name),
      amount: requireField(data, "amount", name),
      prior_amount: requireField(data, "prior_amount", name),
    };
  },

  // -------------------------------------------------------------------------
  sme_wd(topics, data, _envelope) {
    const name = "sme_wd";
    requireTopics(topics, 3, name);
    return {
      type: name,
      invoice_id: topics[2],
      amount: requireField(data, "amount", name),
      recipient: requireField(data, "recipient", name),
    };
  },

  // -------------------------------------------------------------------------
  inv_claim(topics, _data, _envelope) {
    const name = "inv_claim";
    // Topics: [fixed, name, investor, invoice_id]
    requireTopics(topics, 4, name);
    return {
      type: name,
      investor: topics[2],
      invoice_id: topics[3],
    };
  },

  // -------------------------------------------------------------------------
  fund_can(topics, data, _envelope) {
    const name = "fund_can";
    requireTopics(topics, 3, name);
    return {
      type: name,
      invoice_id: topics[2],
      funded_amount: requireField(data, "funded_amount", name),
    };
  },

  // -------------------------------------------------------------------------
  refunded(topics, data, _envelope) {
    const name = "refunded";
    // Topics: [fixed, name, investor, invoice_id]
    requireTopics(topics, 4, name);
    return {
      type: name,
      investor: topics[2],
      invoice_id: topics[3],
      amount: requireField(data, "amount", name),
    };
  },

  // -------------------------------------------------------------------------
  dust_sw(topics, data, _envelope) {
    const name = "dust_sw";
    requireTopics(topics, 2, name);
    return {
      type: name,
      invoice_id: requireField(data, "invoice_id", name),
      token: requireField(data, "token", name),
      amount: requireField(data, "amount", name),
    };
  },

  // -------------------------------------------------------------------------
  att_bind(topics, data, _envelope) {
    const name = "att_bind";
    requireTopics(topics, 2, name);
    return {
      type: name,
      invoice_id: requireField(data, "invoice_id", name),
      digest: requireField(data, "digest", name),
    };
  },

  // -------------------------------------------------------------------------
  att_app(topics, data, _envelope) {
    const name = "att_app";
    requireTopics(topics, 2, name);
    return {
      type: name,
      invoice_id: requireField(data, "invoice_id", name),
      index: requireField(data, "index", name),
      digest: requireField(data, "digest", name),
    };
  },

  // -------------------------------------------------------------------------
  att_rev(topics, data, _envelope) {
    const name = "att_rev";
    requireTopics(topics, 2, name);
    return {
      type: name,
      invoice_id: requireField(data, "invoice_id", name),
      index: requireField(data, "index", name),
    };
  },

  // -------------------------------------------------------------------------
  al_ena(topics, data, _envelope) {
    const name = "al_ena";
    requireTopics(topics, 2, name);
    return {
      type: name,
      invoice_id: requireField(data, "invoice_id", name),
      active: requireField(data, "active", name),
    };
  },

  // -------------------------------------------------------------------------
  al_set(topics, data, _envelope) {
    const name = "al_set";
    requireTopics(topics, 2, name);
    return {
      type: name,
      invoice_id: requireField(data, "invoice_id", name),
      investor: requireField(data, "investor", name),
      allowed: requireField(data, "allowed", name),
    };
  },

  // -------------------------------------------------------------------------
  upgrade(topics, data, _envelope) {
    const name = "upgrade";
    requireTopics(topics, 3, name);
    return {
      type: name,
      invoice_id: topics[2],
      new_wasm_hash: requireField(data, "new_wasm_hash", name),
    };
  },
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Parse a single raw Soroban event envelope.
 *
 * @param {object} envelope  Raw event as returned by the Soroban RPC
 *   (must have a `topics` array and a `data` field).
 * @param {{ warn?: (msg: string, raw: unknown) => void }} [opts]
 * @returns {object} Typed event object, or unknown-event record.
 * @throws {ParseError} On malformed envelopes or malformed known-event data.
 */
function parseEvent(envelope, opts = {}) {
  const warn = opts.warn ?? ((msg, _raw) => console.warn(`[karis-ky/events] ${msg}`));

  if (envelope == null || typeof envelope !== "object") {
    throw new ParseError("envelope must be an object", { envelope });
  }

  const { topics, data } = envelope;

  if (!Array.isArray(topics)) {
    throw new ParseError("envelope.topics must be an array", { envelope });
  }

  if (topics.length < 2) {
    throw new ParseError(
      `envelope.topics must have at least 2 entries, got ${topics.length}`,
      { envelope }
    );
  }

  const name = topics[1];
  if (typeof name !== "string" || name.length === 0) {
    throw new ParseError(
      `envelope.topics[1] (name) must be a non-empty string, got ${JSON.stringify(name)}`,
      { envelope }
    );
  }

  if (!KNOWN_EVENT_NAMES.has(name)) {
    warn(`unknown event name "${name}" — skipping`, envelope);
    return { type: "unknown", name, raw: envelope };
  }

  const parser = PARSERS[name];
  // If a name is in KNOWN_EVENT_NAMES, its parser must exist (enforced by coverage test).
  if (typeof parser !== "function") {
    throw new ParseError(
      `Internal: no parser for known event name "${name}"`,
      { name, envelope }
    );
  }

  const normalizedData = data != null && typeof data === "object" && !Array.isArray(data)
    ? /** @type {Record<string,unknown>} */ (data)
    : {};

  return parser(topics, normalizedData, envelope);
}

/**
 * Parse an array of raw event envelopes, skipping unknown topics with a
 * warning.  Throws on the first malformed known-event payload.
 *
 * @param {object[]} envelopes
 * @param {{ warn?: (msg: string, raw: unknown) => void }} [opts]
 * @returns {object[]}
 */
function parseEvents(envelopes, opts = {}) {
  if (!Array.isArray(envelopes)) {
    throw new ParseError("parseEvents: input must be an array");
  }
  return envelopes.map((env) => parseEvent(env, opts));
}

module.exports = { parseEvent, parseEvents, KNOWN_EVENT_NAMES, ParseError };
