/**
 * Event parser tests for docs/sdk/events.js
 *
 * Three test groups, matching the task requirements:
 *
 * 1. COVERAGE CROSS-CHECK
 *    Derives the expected event-name set from docs/EVENT_SCHEMA.md and asserts
 *    every contract name symbol has a parser entry.  Fails when the contract
 *    adds an event without SDK support.
 *
 * 2. UNKNOWN / OLDER-VERSION PAYLOAD POLICY
 *    - Well-formed envelope with unknown topic[1] → skip-with-warning record,
 *      never throws.
 *    - Malformed known-event data → throws ParseError.
 *    - Malformed envelope structure → throws ParseError.
 *
 * 3. FIXTURE-BASED PARSER TESTS
 *    Every committed fixture in docs/sdk/fixtures/ is loaded and round-trip
 *    parsed.  Each parsed result is validated for field presence and correct
 *    type.
 *
 * Run from docs/:
 *   node --test tests/events.test.js
 */

"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { parseEvent, parseEvents, KNOWN_EVENT_NAMES, ParseError } =
  require("../sdk/events.js");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const FIXTURES_DIR = path.join(__dirname, "..", "sdk", "fixtures");
const SCHEMA_PATH  = path.join(__dirname, "..", "EVENT_SCHEMA.md");

/** Load a fixture by its event name symbol (e.g. "funded"). */
function loadFixture(name) {
  const p = path.join(FIXTURES_DIR, `${name}.json`);
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

/** Collect all fixture files and return their base names (without .json). */
function listFixtureNames() {
  return fs
    .readdirSync(FIXTURES_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.replace(/\.json$/, ""));
}

/**
 * Extract the set of `name` symbol values from EVENT_SCHEMA.md by scanning
 * the catalog table rows.  The table uses backtick-quoted symbol cells like:
 *   | `EscrowInitialized` | `escrow_ii` | ...
 * This regex captures the second backtick column in each such row.
 */
function extractSchemaNames() {
  const md = fs.readFileSync(SCHEMA_PATH, "utf8");
  const names = new Set();
  // Match lines of the catalog table: | `RustName` | `symbol` | ...
  const TABLE_ROW = /^\|\s*`[A-Za-z]+`\s*\|\s*`([a-z_]+)`\s*\|/gm;
  let m;
  while ((m = TABLE_ROW.exec(md)) !== null) {
    names.add(m[1]);
  }
  return names;
}

/** Silence warn callbacks in tests that deliberately exercise unknown topics. */
const silentWarn = () => {};

// ---------------------------------------------------------------------------
// 1. COVERAGE CROSS-CHECK
// ---------------------------------------------------------------------------

describe("Coverage cross-check", () => {
  it("KNOWN_EVENT_NAMES contains every symbol listed in EVENT_SCHEMA.md", () => {
    const schemaNames = extractSchemaNames();
    assert.ok(
      schemaNames.size > 0,
      "extractSchemaNames() returned empty — check the regex against EVENT_SCHEMA.md"
    );
    for (const name of schemaNames) {
      assert.ok(
        KNOWN_EVENT_NAMES.has(name),
        `EVENT_SCHEMA.md lists "${name}" but it is absent from KNOWN_EVENT_NAMES in events.js`
      );
    }
  });

  it("every entry in KNOWN_EVENT_NAMES has a committed fixture file", () => {
    const fixtureNames = new Set(listFixtureNames());
    for (const name of KNOWN_EVENT_NAMES) {
      assert.ok(
        fixtureNames.has(name),
        `KNOWN_EVENT_NAMES contains "${name}" but docs/sdk/fixtures/${name}.json is missing`
      );
    }
  });

  it("every committed fixture file has a name in KNOWN_EVENT_NAMES", () => {
    // This catches stale fixtures left after a contract event is removed.
    const fixtureNames = listFixtureNames();
    for (const name of fixtureNames) {
      assert.ok(
        KNOWN_EVENT_NAMES.has(name),
        `Fixture "${name}.json" exists but "${name}" is not in KNOWN_EVENT_NAMES — remove the stale fixture or add the name`
      );
    }
  });

  it("every entry in KNOWN_EVENT_NAMES is parseable via its fixture", () => {
    // Quick smoke-check: every known name must produce a typed result, not throw.
    for (const name of KNOWN_EVENT_NAMES) {
      const env = loadFixture(name);
      let result;
      try {
        result = parseEvent(env, { warn: silentWarn });
      } catch (err) {
        assert.fail(`parseEvent threw for known event "${name}": ${err.message}`);
      }
      assert.equal(
        result.type,
        name,
        `parseEvent for "${name}" returned type="${result.type}" instead of "${name}"`
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 2. UNKNOWN / OLDER-VERSION PAYLOAD POLICY
// ---------------------------------------------------------------------------

describe("Unknown-topic policy", () => {
  it("returns an unknown record for an unrecognised name symbol", () => {
    const env = { topics: ["some_struct_sym", "future_event_v9"], data: { foo: 1 } };
    const warnings = [];
    const result = parseEvent(env, { warn: (msg, raw) => warnings.push({ msg, raw }) });

    assert.equal(result.type, "unknown");
    assert.equal(result.name, "future_event_v9");
    assert.deepEqual(result.raw, env);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].msg.includes("future_event_v9"));
  });

  it("never throws on a well-formed unknown topic even with arbitrary data", () => {
    const cases = [
      { topics: ["x", "mystery_v2"],       data: null },
      { topics: ["x", "mystery_v2"],       data: {} },
      { topics: ["x", "mystery_v2"],       data: { a: 1, b: [1, 2, 3] } },
      { topics: ["x", "mystery_v2", "ID"], data: { nested: { deep: true } } },
    ];
    for (const env of cases) {
      assert.doesNotThrow(
        () => parseEvent(env, { warn: silentWarn }),
        `Should not throw for unknown topic with data=${JSON.stringify(env.data)}`
      );
    }
  });

  it("parseEvents tolerates mixed known and unknown events without throwing", () => {
    const envelopes = [
      loadFixture("funded"),
      { topics: ["x", "new_event_42"], data: { irrelevant: true } },
      loadFixture("escrow_sd"),
    ];
    const results = parseEvents(envelopes, { warn: silentWarn });
    assert.equal(results.length, 3);
    assert.equal(results[0].type, "funded");
    assert.equal(results[1].type, "unknown");
    assert.equal(results[2].type, "escrow_sd");
  });
});

describe("Malformed-payload policy", () => {
  it("throws ParseError when envelope is not an object", () => {
    for (const bad of [null, undefined, 42, "string", true]) {
      assert.throws(
        () => parseEvent(bad),
        ParseError,
        `Expected ParseError for envelope=${JSON.stringify(bad)}`
      );
    }
  });

  it("throws ParseError when topics is not an array", () => {
    assert.throws(
      () => parseEvent({ topics: null, data: {} }),
      ParseError
    );
    assert.throws(
      () => parseEvent({ topics: "funded", data: {} }),
      ParseError
    );
  });

  it("throws ParseError when topics has fewer than 2 entries", () => {
    assert.throws(
      () => parseEvent({ topics: [], data: {} }),
      ParseError
    );
    assert.throws(
      () => parseEvent({ topics: ["escrow_funded"], data: {} }),
      ParseError
    );
  });

  it("throws ParseError when topic[1] (name) is not a non-empty string", () => {
    assert.throws(
      () => parseEvent({ topics: ["escrow_funded", 42], data: {} }),
      ParseError
    );
    assert.throws(
      () => parseEvent({ topics: ["escrow_funded", ""], data: {} }),
      ParseError
    );
    assert.throws(
      () => parseEvent({ topics: ["escrow_funded", null], data: {} }),
      ParseError
    );
  });

  it("throws ParseError for a known event with a missing required data field", () => {
    // "funded" requires data.amount
    const env = {
      topics: ["escrow_funded", "funded", "INV001", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"],
      data: {
        // amount intentionally omitted
        funded_amount: "5000000000",
        status: 0,
        investor_effective_yield_bps: 500,
        tier_lock_secs: 0,
      },
    };
    let caughtErr;
    try {
      parseEvent(env);
    } catch (e) {
      caughtErr = e;
    }
    assert.ok(caughtErr instanceof ParseError, `Expected ParseError, got: ${caughtErr}`);
    assert.ok(
      caughtErr.message.includes("amount"),
      `Expected error to mention missing field "amount", got: ${caughtErr.message}`
    );
    assert.equal(caughtErr.eventName, "funded");
  });

  it("throws ParseError for a known event with too few topics", () => {
    // "funded" needs 4 topics (fixed, name, invoice_id, investor)
    const env = {
      topics: ["escrow_funded", "funded", "INV001"],   // investor missing
      data: {
        amount: "1000000000",
        funded_amount: "5000000000",
        status: 0,
        investor_effective_yield_bps: 500,
        tier_lock_secs: 0,
      },
    };
    assert.throws(() => parseEvent(env), ParseError);
  });

  it("throws ParseError for a known event with null data and required data fields", () => {
    // "escrow_sd" needs data.funded_amount etc.; null data should throw
    const env = {
      topics: ["escrow_settled", "escrow_sd", "INV001"],
      data: null,
    };
    assert.throws(() => parseEvent(env), ParseError);
  });

  it("ParseError carries eventName for known-event failures", () => {
    const env = {
      topics: ["maturity_updated_event", "maturity", "INV001"],
      data: { old_maturity: 1000 /* new_maturity missing */ },
    };
    let caughtErr;
    try {
      parseEvent(env);
    } catch (e) {
      caughtErr = e;
    }
    assert.ok(caughtErr instanceof ParseError, `Expected ParseError, got: ${caughtErr}`);
    assert.equal(caughtErr.eventName, "maturity");
  });
});

// ---------------------------------------------------------------------------
// 3. FIXTURE-BASED PARSER TESTS
// ---------------------------------------------------------------------------

describe("Fixture: escrow_ii (EscrowInitialized)", () => {
  const env = loadFixture("escrow_ii");
  it("parses without throwing", () => {
    assert.doesNotThrow(() => parseEvent(env));
  });
  it("returns type escrow_ii", () => {
    assert.equal(parseEvent(env).type, "escrow_ii");
  });
  it("carries escrow object", () => {
    const r = parseEvent(env);
    assert.ok(r.escrow != null);
    assert.equal(r.escrow.invoice_id, "INV001");
  });
  it("carries funding_token, treasury, registry, has_maturity_lock", () => {
    const r = parseEvent(env);
    assert.equal(typeof r.funding_token, "string");
    assert.equal(typeof r.treasury, "string");
    assert.equal(typeof r.registry, "string");
    assert.equal(r.has_maturity_lock, true);
  });
  it("accepts null registry (optional field)", () => {
    const clone = JSON.parse(JSON.stringify(env));
    clone.data.registry = null;
    const r = parseEvent(clone);
    assert.equal(r.registry, null);
  });
  it("accepts missing registry key (optional field)", () => {
    const clone = JSON.parse(JSON.stringify(env));
    delete clone.data.registry;
    const r = parseEvent(clone);
    assert.equal(r.registry, null);
  });
});

describe("Fixture: inv_cap (MaxUniqueInvestorsCapLowered)", () => {
  const env = loadFixture("inv_cap");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type inv_cap", () => { assert.equal(parseEvent(env).type, "inv_cap"); });
  it("carries invoice_id from topic[2]", () => {
    assert.equal(parseEvent(env).invoice_id, "INV001");
  });
  it("carries old_cap and new_cap", () => {
    const r = parseEvent(env);
    assert.equal(r.old_cap, 100);
    assert.equal(r.new_cap, 50);
  });
});

describe("Fixture: funded (EscrowFunded)", () => {
  const env = loadFixture("funded");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type funded", () => { assert.equal(parseEvent(env).type, "funded"); });
  it("carries invoice_id and investor from topics", () => {
    const r = parseEvent(env);
    assert.equal(r.invoice_id, "INV001");
    assert.equal(typeof r.investor, "string");
  });
  it("carries all data fields including tier_lock_secs", () => {
    const r = parseEvent(env);
    assert.ok("amount" in r);
    assert.ok("funded_amount" in r);
    assert.ok("status" in r);
    assert.ok("investor_effective_yield_bps" in r);
    assert.ok("tier_lock_secs" in r);
    assert.equal(r.tier_lock_secs, 7776000);
  });
});

describe("Fixture: part_set (EscrowPartialSettle)", () => {
  const env = loadFixture("part_set");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type part_set", () => { assert.equal(parseEvent(env).type, "part_set"); });
  it("carries invoice_id and funded_amount", () => {
    const r = parseEvent(env);
    assert.equal(r.invoice_id, "INV001");
    assert.ok("funded_amount" in r);
  });
});

describe("Fixture: escrow_sd (EscrowSettled)", () => {
  const env = loadFixture("escrow_sd");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type escrow_sd", () => { assert.equal(parseEvent(env).type, "escrow_sd"); });
  it("carries settled_at_ledger_timestamp", () => {
    const r = parseEvent(env);
    assert.equal(r.settled_at_ledger_timestamp, 1714200000);
  });
  it("carries funded_amount, yield_bps, maturity", () => {
    const r = parseEvent(env);
    assert.ok("funded_amount" in r);
    assert.ok("yield_bps" in r);
    assert.ok("maturity" in r);
  });
});

describe("Fixture: maturity (MaturityUpdatedEvent)", () => {
  const env = loadFixture("maturity");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type maturity", () => { assert.equal(parseEvent(env).type, "maturity"); });
  it("carries old_maturity and new_maturity", () => {
    const r = parseEvent(env);
    assert.ok("old_maturity" in r);
    assert.ok("new_maturity" in r);
  });
});

describe("Fixture: admin (AdminTransferredEvent)", () => {
  const env = loadFixture("admin");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type admin", () => { assert.equal(parseEvent(env).type, "admin"); });
  it("carries invoice_id and new_admin", () => {
    const r = parseEvent(env);
    assert.equal(r.invoice_id, "INV001");
    assert.equal(typeof r.new_admin, "string");
  });
});

describe("Fixture: adm_prop (AdminProposedEvent)", () => {
  const env = loadFixture("adm_prop");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type adm_prop", () => { assert.equal(parseEvent(env).type, "adm_prop"); });
  it("carries current_admin and pending_admin", () => {
    const r = parseEvent(env);
    assert.ok("current_admin" in r);
    assert.ok("pending_admin" in r);
  });
});

describe("Fixture: ben_rot (BeneficiaryRotated)", () => {
  const env = loadFixture("ben_rot");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type ben_rot", () => { assert.equal(parseEvent(env).type, "ben_rot"); });
  it("carries prior_sme and new_sme", () => {
    const r = parseEvent(env);
    assert.ok("prior_sme" in r);
    assert.ok("new_sme" in r);
  });
});

describe("Fixture: fund_tgt (FundingTargetUpdated)", () => {
  const env = loadFixture("fund_tgt");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type fund_tgt", () => { assert.equal(parseEvent(env).type, "fund_tgt"); });
  it("carries old_target and new_target", () => {
    const r = parseEvent(env);
    assert.ok("old_target" in r);
    assert.ok("new_target" in r);
  });
});

describe("Fixture: legalhld (LegalHoldChanged)", () => {
  const env = loadFixture("legalhld");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type legalhld", () => { assert.equal(parseEvent(env).type, "legalhld"); });
  it("carries invoice_id and active", () => {
    const r = parseEvent(env);
    assert.equal(r.invoice_id, "INV001");
    assert.equal(r.active, 1);
  });
});

describe("Fixture: lh_req (LegalHoldClearRequested)", () => {
  const env = loadFixture("lh_req");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type lh_req", () => { assert.equal(parseEvent(env).type, "lh_req"); });
  it("carries invoice_id and clearable_at", () => {
    const r = parseEvent(env);
    assert.equal(r.invoice_id, "INV001");
    assert.equal(r.clearable_at, 1714270800);
  });
});

describe("Fixture: coll_rec (CollateralRecordedEvt)", () => {
  const env = loadFixture("coll_rec");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type coll_rec", () => { assert.equal(parseEvent(env).type, "coll_rec"); });
  it("carries invoice_id, amount, prior_amount from data (not topics)", () => {
    const r = parseEvent(env);
    assert.equal(r.invoice_id, "INV001");
    assert.ok("amount" in r);
    assert.ok("prior_amount" in r);
  });
});

describe("Fixture: sme_wd (SmeWithdrew)", () => {
  const env = loadFixture("sme_wd");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type sme_wd", () => { assert.equal(parseEvent(env).type, "sme_wd"); });
  it("carries invoice_id, amount, recipient", () => {
    const r = parseEvent(env);
    assert.equal(r.invoice_id, "INV001");
    assert.ok("amount" in r);
    assert.ok("recipient" in r, "sme_wd must include recipient field (added to SmeWithdrew struct)");
  });
});

describe("Fixture: inv_claim (InvestorPayoutClaimed)", () => {
  const env = loadFixture("inv_claim");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type inv_claim", () => { assert.equal(parseEvent(env).type, "inv_claim"); });
  it("carries investor from topic[2] and invoice_id from topic[3]", () => {
    const r = parseEvent(env);
    assert.equal(r.invoice_id, "INV001");
    assert.equal(typeof r.investor, "string");
  });
  it("accepts empty-map data payload", () => {
    const clone = JSON.parse(JSON.stringify(env));
    clone.data = {};
    assert.doesNotThrow(() => parseEvent(clone));
  });
  it("accepts null data payload", () => {
    const clone = JSON.parse(JSON.stringify(env));
    clone.data = null;
    assert.doesNotThrow(() => parseEvent(clone));
  });
});

describe("Fixture: fund_can (FundingCancelled)", () => {
  const env = loadFixture("fund_can");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type fund_can", () => { assert.equal(parseEvent(env).type, "fund_can"); });
  it("carries invoice_id and funded_amount", () => {
    const r = parseEvent(env);
    assert.equal(r.invoice_id, "INV001");
    assert.ok("funded_amount" in r);
  });
});

describe("Fixture: refunded (InvestorRefundedEvt)", () => {
  const env = loadFixture("refunded");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type refunded", () => { assert.equal(parseEvent(env).type, "refunded"); });
  it("carries investor from topic[2], invoice_id from topic[3], amount", () => {
    const r = parseEvent(env);
    assert.equal(typeof r.investor, "string");
    assert.equal(r.invoice_id, "INV001");
    assert.ok("amount" in r);
  });
});

describe("Fixture: dust_sw (TreasuryDustSwept)", () => {
  const env = loadFixture("dust_sw");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type dust_sw", () => { assert.equal(parseEvent(env).type, "dust_sw"); });
  it("carries invoice_id, token, amount from data (not topics)", () => {
    const r = parseEvent(env);
    assert.equal(r.invoice_id, "INV001");
    assert.ok("token" in r);
    assert.ok("amount" in r);
  });
});

describe("Fixture: att_bind (PrimaryAttestationBound)", () => {
  const env = loadFixture("att_bind");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type att_bind", () => { assert.equal(parseEvent(env).type, "att_bind"); });
  it("carries invoice_id and digest from data", () => {
    const r = parseEvent(env);
    assert.equal(r.invoice_id, "INV001");
    assert.ok("digest" in r);
  });
});

describe("Fixture: att_app (AttestationDigestAppended)", () => {
  const env = loadFixture("att_app");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type att_app", () => { assert.equal(parseEvent(env).type, "att_app"); });
  it("carries invoice_id, index, digest", () => {
    const r = parseEvent(env);
    assert.equal(r.invoice_id, "INV001");
    assert.equal(r.index, 1);
    assert.ok("digest" in r);
  });
});

describe("Fixture: att_rev (AttestationDigestRevoked)", () => {
  const env = loadFixture("att_rev");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type att_rev", () => { assert.equal(parseEvent(env).type, "att_rev"); });
  it("carries invoice_id and index", () => {
    const r = parseEvent(env);
    assert.equal(r.invoice_id, "INV001");
    assert.equal(r.index, 1);
  });
});

describe("Fixture: al_ena (AllowlistEnabledChanged)", () => {
  const env = loadFixture("al_ena");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type al_ena", () => { assert.equal(parseEvent(env).type, "al_ena"); });
  it("carries invoice_id and active from data", () => {
    const r = parseEvent(env);
    assert.equal(r.invoice_id, "INV001");
    assert.equal(r.active, 1);
  });
});

describe("Fixture: al_set (InvestorAllowlistChanged)", () => {
  const env = loadFixture("al_set");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type al_set", () => { assert.equal(parseEvent(env).type, "al_set"); });
  it("carries invoice_id, investor, allowed from data", () => {
    const r = parseEvent(env);
    assert.equal(r.invoice_id, "INV001");
    assert.equal(typeof r.investor, "string");
    assert.equal(r.allowed, 1);
  });
});

describe("Fixture: upgrade (ContractUpgraded)", () => {
  const env = loadFixture("upgrade");
  it("parses without throwing", () => { assert.doesNotThrow(() => parseEvent(env)); });
  it("returns type upgrade", () => { assert.equal(parseEvent(env).type, "upgrade"); });
  it("carries invoice_id from topic[2] and new_wasm_hash from data", () => {
    const r = parseEvent(env);
    assert.equal(r.invoice_id, "INV001");
    assert.ok("new_wasm_hash" in r);
  });
});
