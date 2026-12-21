import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('./app.js', import.meta.url), 'utf8');
const context = {};
vm.runInNewContext(source, context);

test('renders legal-hold status and the blocked operations', () => {
  const html = context.renderFreezeStatus({
    legal_hold_active: true,
    dispute_paused: false,
  });

  assert.match(html, /Legal hold active/);
  assert.match(html, /funding \(including committed funding\)/);
  assert.match(html, /settlement, SME withdrawal, investor payout claims, and terminal dust sweep/);
  assert.doesNotMatch(html, /Dispute pause active/);
});

test('renders dispute-pause status and the blocked operations', () => {
  const html = context.renderFreezeStatus({
    legal_hold_active: false,
    dispute_paused: true,
  });

  assert.match(html, /Dispute pause active/);
  assert.match(html, /funding, settlement, SME withdrawal, and investor payout claims/);
  assert.doesNotMatch(html, /Legal hold active/);
});

test('renders both active freeze types and rejects incomplete backend status', () => {
  const html = context.renderFreezeStatus({
    legal_hold_active: true,
    dispute_paused: true,
  });

  assert.match(html, /Legal hold active/);
  assert.match(html, /Dispute pause active/);
  assert.throws(
    () => context.renderFreezeStatus({ legal_hold_active: false }),
    /invalid escrow freeze status/,
  );
});

test('loads freeze state from the backend and renders the dispute pause', async () => {
  const elements = {
    status: { innerHTML: '' },
    'freeze-status': { innerHTML: '', textContent: '' },
  };
  const requests = [];
  context.document = {
    getElementById: (id) => elements[id],
  };
  context.fetch = async (url) => {
    requests.push(url);
    return {
      ok: true,
      status: 200,
      json: async () => url.endsWith('/api/escrow-status')
        ? { legal_hold_active: false, dispute_paused: true }
        : { status: 'ok', service: 'backend', contracts: ['escrow'] },
    };
  };

  await context.loadStatus();

  assert.ok(requests.some((url) => url.endsWith('/api/escrow-status')));
  assert.match(elements['freeze-status'].innerHTML, /Dispute pause active/);
  assert.match(elements['freeze-status'].innerHTML, /investor payout claims/);
});

// ---------------------------------------------------------------------------
// #1113 Error architecture: mapper coverage, boundaries, retry affordances
// ---------------------------------------------------------------------------

const typesSource = readFileSync(`${__dirname}/../sdk-ts/src/types.ts`, 'utf8');

function sdkKnownErrorCodes() {
  const codes = new Set();
  const re = /['"]([A-Z][A-Z0-9_]{2,})['"]/g;
  let match;
  while ((match = re.exec(typesSource)) !== null) {
    codes.add(match[1]);
  }
  return [...codes].sort();
}

test('error mapper covers every SDK-known error code', () => {
  const codes = sdkKnownErrorCodes();
  assert.ok(codes.length > 0, 'expected to discover SDK error codes from types.ts');
  const missing = codes.filter((code) => !context.ERROR_COPY || !context.ERROR_COPY[code]);
  assert.deepEqual(
    missing,
    [],
    `missing user copy for error codes: ${missing.join(', ')}`,
  );
  for (const code of codes) {
    const entry = context.ERROR_COPY[code];
    assert.equal(typeof entry.message, 'string');
    assert.ok(entry.message.length > 0, `${code} needs a plain-language message`);
    assert.ok(Array.isArray(entry.actions), `${code} needs recommended actions`);
  }
});

test('error mapper maps network and SDK failures to actionable copy', () => {
  const network = context.mapError({ kind: 'network', status: 0 });
  assert.equal(network.retryable, true);
  assert.ok(network.actions.length > 0);

  const rateLimited = context.mapError({ kind: 'http', status: 429, retryAfter: 2 });
  assert.equal(rateLimited.retryable, true);
  assert.equal(rateLimited.retryAfterMs, 2000);

  const breaker = context.mapError({ code: 'RPC_BREAKER_OPEN' });
  assert.equal(breaker.retryable, true);
});

test('error boundary renders per-zone fallback instead of blanking the app', () => {
  const zones = {
    dashboard: { innerHTML: '' },
    claim: { innerHTML: '' },
  };
  context.document = { getElementById: (id) => zones[id] };

  context.renderZone('dashboard', () => {
    throw new Error('boom');
  });
  context.renderZone('claim', () => '<p>claim ok</p>');

  assert.match(zones.dashboard.innerHTML, /data-error-boundary="dashboard"/);
  assert.match(zones.dashboard.innerHTML, /Try again/);
  assert.match(zones.claim.innerHTML, /claim ok/);
});

test('retry honors 429 Retry-After with bounded backoff', async () => {
  const delays = [];
  const originalSetTimeout = context.setTimeout;
  context.setTimeout = (fn, ms) => {
    delays.push(ms);
    fn();
    return 0;
  };
  let attempts = 0;
  context.fetch = async () => {
    attempts += 1;
    if (attempts < 3) {
      return {
        ok: false,
        status: 429,
        headers: { get: (name) => (name.toLowerCase() === 'retry-after' ? '1' : null) },
        json: async () => ({}),
      };
    }
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ok: true }) };
  };

  const result = await context.fetchWithRetry('/api/positions', { maxAttempts: 5 });
  context.setTimeout = originalSetTimeout;

  assert.equal(result.ok, true);
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [1000, 1000]);
});

// ---------------------------------------------------------------------------
// #1114 Live funding progress: subscription, reconciliation, replay fixtures
// ---------------------------------------------------------------------------

const replayFixture = JSON.parse(
  readFileSync(`${__dirname}/fixtures/funding-replay.json`, 'utf8'),
);

test('funding progress applies optimistic deltas then converges to authoritative totals', () => {
  const store = context.createFundingProgressStore();
  store.applyAuthoritative('escrow-1', { funded: 100, target: 1000 });

  store.applyEvent({ type: 'FundReceived', escrowId: 'escrow-1', amount: 250 });
  assert.equal(store.get('escrow-1').funded, 350);

  store.applyAuthoritative('escrow-1', { funded: 300, target: 1000 });
  assert.equal(store.get('escrow-1').funded, 300);
});

test('funding progress converges under out-of-order replay fixtures', () => {
  const store = context.createFundingProgressStore();
  for (const event of replayFixture.outOfOrder) {
    store.applyEvent(event);
  }
  store.applyAuthoritative('escrow-1', replayFixture.authoritative);
  assert.equal(store.get('escrow-1').funded, replayFixture.authoritative.funded);
});

test('subscription reconnect uses bounded backoff under reconnect storms', () => {
  const delays = [];
  const originalSetTimeout = context.setTimeout;
  context.setTimeout = (fn, ms) => {
    delays.push(ms);
    return 0;
  };
  const sub = context.createEventSubscription({ onEvent: () => {} });
  for (let i = 0; i < 6; i += 1) {
    sub.scheduleReconnect();
  }
  context.setTimeout = originalSetTimeout;

  assert.ok(delays.length === 6);
  assert.ok(delays[delays.length - 1] <= context.MAX_RECONNECT_BACKOFF_MS);
  for (let i = 1; i < delays.length; i += 1) {
    assert.ok(delays[i] >= delays[i - 1]);
  }
});

// ---------------------------------------------------------------------------
// #1116 Data layer: TTLs, de-duplication, stale-on-error
// ---------------------------------------------------------------------------

test('data layer enforces per-class TTLs with fake timers', () => {
  let now = 0;
  const layer = context.createDataLayer({ now: () => now });
  layer.setPolicy({ positions: 1000, aggregates: 5000, tiers: Infinity });

  let calls = 0;
  layer.register('positions', async () => {
    calls += 1;
    return { v: calls };
  });

  return layer.read('positions').then(() => {
    now = 500;
    return layer.read('positions');
  }).then(() => {
    assert.equal(calls, 1);
    now = 1500;
    return layer.read('positions');
  }).then(() => {
    assert.equal(calls, 2);
  });
});

test('data layer de-duplicates in-flight requests', async () => {
  const layer = context.createDataLayer({ now: () => 0 });
  let calls = 0;
  layer.register('positions', async () => {
    calls += 1;
    return { v: calls };
  });
  const [a, b] = await Promise.all([layer.read('positions'), layer.read('positions')]);
  assert.equal(calls, 1);
  assert.deepEqual(a, b);
});

test('data layer serves stale data on error with staleness indicator', async () => {
  let now = 0;
  let fail = false;
  const layer = context.createDataLayer({ now: () => now });
  layer.setPolicy({ positions: 1000 });
  layer.register('positions', async () => {
    if (fail) throw new Error('down');
    return { v: 1 };
  });
  await layer.read('positions');
  now = 5000;
  fail = true;
  const result = await layer.read('positions');
  assert.equal(result.stale, true);
  assert.deepEqual(result.data, { v: 1 });
});

// ---------------------------------------------------------------------------
// #1115 Accessibility: keyboard navigation for enumerated flows
// ---------------------------------------------------------------------------

const a11yFlows = ['dashboard', 'claim', 'delegate', 'reinvest', 'funding-progress'];

for (const flow of a11yFlows) {
  test(`keyboard navigation: ${flow} flow has ordered tab stops and visible focus`, () => {
    const stops = context.getTabOrder(flow);
    assert.ok(stops.length > 0, `${flow} must expose focusable controls`);
    for (const stop of stops) {
      assert.ok(stop.focusVisible, `${flow}:${stop.id} must show visible focus`);
    }
  });
}

test('keyboard navigation: dialogs trap focus', () => {
  const dialog = context.createFocusTrap(['first', 'second', 'last']);
  assert.equal(dialog.next('last'), 'first');
  assert.equal(dialog.prev('first'), 'last');
});
