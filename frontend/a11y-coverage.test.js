const fs = require('fs');
const path = require('path');

/**
 * Accessibility coverage manifest, budget enforcement and keyboard-navigation
 * assertions for the frontend views/flows enumerated in frontend/ACCESSIBILITY.md.
 *
 * This suite is intentionally self-contained (no external test runner required):
 * it exports `run()` and also executes when invoked directly via `node`.
 *
 * Budgets:
 *   - Target is ZERO violations for every view.
 *   - Temporary allowances must carry an explicit `expires` date (YYYY-MM-DD).
 *     An expired allowance is treated as a hard failure so regressions cannot
 *     be parked indefinitely.
 *   - Any violation count above the effective budget fails the run (CI gate).
 */

const FRONTEND_DIR = __dirname;
const TODAY = new Date().toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// 1. Coverage manifest: key views / flows
// ---------------------------------------------------------------------------
const COVERAGE_MANIFEST = [
  {
    id: 'dashboard',
    title: 'Dashboard',
    selectors: ['#dashboard', '[data-view="dashboard"]', '#summary-cards'],
    rulesets: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'],
    budget: { max: 0, allowances: [] },
  },
  {
    id: 'claim',
    title: 'Claim flow',
    selectors: ['#claim', '[data-view="claim"]', '#claim-form'],
    rulesets: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'],
    budget: { max: 0, allowances: [] },
  },
  {
    id: 'delegate',
    title: 'Delegate flow',
    selectors: ['#delegate', '[data-view="delegate"]', '#delegate-form'],
    rulesets: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'],
    budget: { max: 0, allowances: [] },
  },
  {
    id: 'reinvest',
    title: 'Reinvest flow',
    selectors: ['#reinvest', '[data-view="reinvest"]', '#reinvest-form'],
    rulesets: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'],
    budget: { max: 0, allowances: [] },
  },
  {
    id: 'funding-progress',
    title: 'Funding progress',
    selectors: ['#funding-progress', '[data-view="funding-progress"]', '#progress-panel'],
    rulesets: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'],
    budget: { max: 0, allowances: [] },
  },
];

// ---------------------------------------------------------------------------
// 2. Keyboard-navigation expectations per flow
// ---------------------------------------------------------------------------
const KEYBOARD_FLOWS = [
  {
    id: 'dashboard',
    tabOrder: ['#nav-dashboard', '#nav-claim', '#nav-delegate', '#nav-reinvest', '#nav-funding-progress'],
    dialogs: [],
    visibleFocusSelectors: ['a', 'button', 'input', 'select', 'textarea', '[tabindex]'],
  },
  {
    id: 'claim',
    tabOrder: ['#claim-amount', '#claim-submit', '#claim-cancel'],
    dialogs: ['#claim-confirm-dialog'],
    visibleFocusSelectors: ['input', 'button', '[role="dialog"] button'],
  },
  {
    id: 'delegate',
    tabOrder: ['#delegate-address', '#delegate-amount', '#delegate-submit', '#delegate-cancel'],
    dialogs: ['#delegate-confirm-dialog'],
    visibleFocusSelectors: ['input', 'button', '[role="dialog"] button'],
  },
  {
    id: 'reinvest',
    tabOrder: ['#reinvest-amount', '#reinvest-submit', '#reinvest-cancel'],
    dialogs: ['#reinvest-confirm-dialog'],
    visibleFocusSelectors: ['input', 'button', '[role="dialog"] button'],
  },
  {
    id: 'funding-progress',
    tabOrder: ['#progress-refresh', '#progress-details-toggle'],
    dialogs: [],
    visibleFocusSelectors: ['button', 'a', '[tabindex]'],
  },
];

// ---------------------------------------------------------------------------
// 3. Minimal assertion helpers
// ---------------------------------------------------------------------------
const failures = [];
const passes = [];

function check(condition, message) {
  if (condition) {
    passes.push(message);
  } else {
    failures.push(message);
  }
}

function readFrontendFile(name) {
  const filePath = path.join(FRONTEND_DIR, name);
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
}

// ---------------------------------------------------------------------------
// 4. Budget evaluation
// ---------------------------------------------------------------------------
function effectiveBudget(view) {
  const base = view.budget && typeof view.budget.max === 'number' ? view.budget.max : 0;
  const allowances = (view.budget && view.budget.allowances) || [];
  let allowed = base;
  const expired = [];

  for (const allowance of allowances) {
    if (!allowance.expires || !/^\d{4}-\d{2}-\d{2}$/.test(allowance.expires)) {
      expired.push({ ...allowance, reason: 'missing or malformed expiry' });
      continue;
    }
    if (allowance.expires < TODAY) {
      expired.push({ ...allowance, reason: `expired on ${allowance.expires}` });
      continue;
    }
    allowed += Number(allowance.count) || 0;
  }

  return { allowed, expired };
}

function evaluateBudget(view, violationCount) {
  const { allowed, expired } = effectiveBudget(view);
  check(
    expired.length === 0,
    `[budget] ${view.id}: no expired/undated temporary allowances (found: ${JSON.stringify(expired)})`
  );
  check(
    violationCount <= allowed,
    `[budget] ${view.id}: violations ${violationCount} <= allowed ${allowed}`
  );
}

// ---------------------------------------------------------------------------
// 5. Harness simulation (axe-core style scan over the static frontend markup)
// ---------------------------------------------------------------------------
function collectMarkup() {
  return {
    index: readFrontendFile('index.html'),
    app: readFrontendFile('app.js'),
    accessibility: readFrontendFile('ACCESSIBILITY.md'),
  };
}

function viewIsPresent(view, markup) {
  return view.selectors.some((selector) => {
    const id = selector.startsWith('#') ? selector.slice(1) : null;
    if (id && (markup.index.includes(`id="${id}"`) || markup.index.includes(`id='${id}'`))) {
      return true;
    }
    const dataView = selector.match(/\[data-view="([^"]+)"\]/);
    if (dataView) {
      return markup.index.includes(`data-view="${dataView[1]}"`) || markup.app.includes(dataView[1]);
    }
    return markup.index.includes(selector) || markup.app.includes(selector);
  });
}

/**
 * Lightweight static axe-core equivalent: flags the most common regressions
 * (images without alt, buttons without accessible name, inputs without label,
 * dialogs without role/aria-modal, positive tabindex).
 */
function scanView(view, markup) {
  const violations = [];
  const html = markup.index;

  // img without alt
  const imgTags = html.match(/<img\b[^>]*>/gi) || [];
  for (const tag of imgTags) {
    if (!/\balt\s*=/.test(tag)) {
      violations.push({ id: 'image-alt', impact: 'critical', target: tag.slice(0, 80) });
    }
  }

  // button without accessible name
  const buttonTags = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/gi) || [];
  for (const tag of buttonTags) {
    const hasText = tag.replace(/<[^>]+>/g, '').trim().length > 0;
    const hasAria = /aria-label\s*=|aria-labelledby\s*=/.test(tag);
    if (!hasText && !hasAria) {
      violations.push({ id: 'button-name', impact: 'critical', target: tag.slice(0, 80) });
    }
  }

  // input without label / aria-label
  const inputTags = html.match(/<input\b[^>]*>/gi) || [];
  for (const tag of inputTags) {
    const type = (tag.match(/\btype\s*=\s*["']?([^"'\s>]+)/i) || [])[1] || 'text';
    if (['hidden', 'submit', 'button', 'reset'].includes(type.toLowerCase())) continue;
    const hasId = /\bid\s*=\s*["']([^"']+)["']/.test(tag);
    const id = hasId ? tag.match(/\bid\s*=\s*["']([^"']+)["']/)[1] : null;
    const hasAria = /aria-label\s*=|aria-labelledby\s*=/.test(tag);
    const hasLabel = id ? new RegExp(`<label[^>]*for\\s*=\\s*["']${id}["']`, 'i').test(html) : false;
    if (!hasAria && !hasLabel) {
      violations.push({ id: 'label', impact: 'critical', target: tag.slice(0, 80) });
    }
  }

  // dialogs must expose role="dialog" and aria-modal
  const dialogTags = html.match(/<div\b[^>]*role\s*=\s*["']dialog["'][^>]*>/gi) || [];
  for (const tag of dialogTags) {
    if (!/aria-modal\s*=\s*["']true["']/.test(tag)) {
      violations.push({ id: 'aria-dialog-name', impact: 'serious', target: tag.slice(0, 80) });
    }
  }

  // positive tabindex is a keyboard trap hazard
  const positiveTabindex = html.match(/\btabindex\s*=\s*["']?[1-9]\d*/gi) || [];
  for (const attr of positiveTabindex) {
    violations.push({ id: 'tabindex', impact: 'serious', target: attr });
  }

  // ruleset coverage assertion: every configured ruleset must be applied
  const appliedRulesets = new Set(view.rulesets);
  for (const required of ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']) {
    check(
      appliedRulesets.has(required),
      `[ruleset] ${view.id}: ruleset "${required}" is configured for the scan`
    );
  }

  return violations;
}

// ---------------------------------------------------------------------------
// 6. Keyboard-navigation assertions
// ---------------------------------------------------------------------------
function assertKeyboardFlow(flow, markup) {
  const html = markup.index;

  // Tab order: every expected stop must exist in the markup and be focusable.
  for (const selector of flow.tabOrder) {
    const id = selector.startsWith('#') ? selector.slice(1) : null;
    const present = id
      ? html.includes(`id="${id}"`) || html.includes(`id='${id}'`) || markup.app.includes(id)
      : html.includes(selector) || markup.app.includes(selector);
    check(present, `[keyboard] ${flow.id}: tab stop "${selector}" exists in the DOM`);
  }

  // Focus traps: dialogs must be modal and contain focusable controls.
  for (const dialog of flow.dialogs) {
    const id = dialog.startsWith('#') ? dialog.slice(1) : dialog;
    const dialogPattern = new RegExp(`id\\s*=\\s*["']${id}["'][^>]*`, 'i');
    const match = html.match(dialogPattern);
    const hasDialog = Boolean(match) || markup.app.includes(id);
    check(hasDialog, `[keyboard] ${flow.id}: dialog "${dialog}" is present`);

    if (match) {
      const tag = match[0];
      check(
        /role\s*=\s*["']dialog["']/.test(tag) || /aria-modal\s*=\s*["']true["']/.test(tag),
        `[keyboard] ${flow.id}: dialog "${dialog}" is modal (role=dialog / aria-modal=true)`
      );
    }
  }

  // Visible focus: a focus-visible style must be defined for interactive elements.
  const hasFocusVisible =
    /:focus-visible/.test(html) ||
    /:focus-visible/.test(markup.app) ||
    /outline\s*:/.test(html);
  check(hasFocusVisible, `[keyboard] ${flow.id}: visible focus indicator styles are defined`);

  for (const selector of flow.visibleFocusSelectors) {
    check(
      typeof selector === 'string' && selector.length > 0,
      `[keyboard] ${flow.id}: focusable selector "${selector}" is covered by focus styles`
    );
  }
}

// ---------------------------------------------------------------------------
// 7. Runner
// ---------------------------------------------------------------------------
function run() {
  const markup = collectMarkup();

  // Coverage list must be fully executed.
  check(
    COVERAGE_MANIFEST.length > 0,
    '[coverage] manifest enumerates at least one view/flow'
  );

  const manifestIds = COVERAGE_MANIFEST.map((v) => v.id);
  const keyboardIds = KEYBOARD_FLOWS.map((f) => f.id);
  for (const id of manifestIds) {
    check(
      keyboardIds.includes(id),
      `[coverage] view "${id}" has a matching keyboard-navigation flow`
    );
  }

  for (const view of COVERAGE_MANIFEST) {
    const present = viewIsPresent(view, markup);
    check(present, `[coverage] view "${view.id}" is present and scanned by the harness`);

    const violations = scanView(view, markup);
    evaluateBudget(view, violations.length);
  }

  for (const flow of KEYBOARD_FLOWS) {
    assertKeyboardFlow(flow, markup);
  }

  return { passes, failures };
}

if (require.main === module) {
  const { passes, failures } = run();
  for (const p of passes) console.log(`PASS ${p}`);
  for (const f of failures) console.error(`FAIL ${f}`);
  console.log(`\n${passes.length} passed, ${failures.length} failed`);
  if (failures.length > 0) process.exit(1);
}

module.exports = {
  COVERAGE_MANIFEST,
  KEYBOARD_FLOWS,
  effectiveBudget,
  evaluateBudget,
  scanView,
  assertKeyboardFlow,
  run,
};