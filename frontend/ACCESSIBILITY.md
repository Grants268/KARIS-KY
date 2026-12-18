# Frontend accessibility baseline

The frontend is a static status page in `index.html` plus interactive
investor flows (dashboard, claim, delegate, reinvest, funding progress). The
automated baseline is zero axe-core violations for WCAG 2.0 A/AA, WCAG 2.1
A/AA, and WCAG 2.2 AA rules across every enumerated view and state.

- loading
- empty (no position)
- healthy (active position, claim available)
- legal-hold / dispute-paused (claim blocked)
- claimed (payout already claimed)
- backend-unavailable

Run the check from the frontend project:

```sh
npm ci --prefix frontend
npm run test:a11y --prefix frontend
```

The frontend unit suite (including component state tests and mock-wallet
action tests) runs alongside the a11y suite in CI:

```sh
npm test --prefix frontend
```

## A11y coverage list

Every view/flow below is enumerated in the harness coverage list and must be
scanned in CI. Adding a view without adding it to the list fails the coverage
assertion.

| View / flow | States scanned |
| --- | --- |
| Dashboard | loading, backend-available, backend-unavailable, error-boundary fallback |
| Claim | idle, submitting, success, contract-error, rate-limited (429) |
| Delegate | idle, submitting, success, contract-error, rate-limited (429) |
| Reinvest | idle, submitting, success, contract-error, rate-limited (429) |
| Funding progress | loading, populated, empty, backend-unavailable |

The live backend message is exposed as a polite status announcement. The green
page badge uses dark text to keep its text contrast above the AA threshold.
Error-boundary fallbacks render inside their zone and never blank the whole
app; each fallback is scanned as part of its view.

## Violation budgets

The target budget is **zero** axe-core violations per view. CI fails when any
view exceeds its budget.

Temporary allowances are permitted only when explicitly listed here with an
owner and an expiry date. An expired allowance fails CI until it is either
fixed or renewed with a new date.

| View | Rule | Allowance | Owner | Expires |
| --- | --- | --- | --- | --- |
| _(none)_ | — | — | — | — |

Axe rulesets include the interactive-component rules (button-name,
label, aria-*, focus-order-semantics, nested-interactive) in addition to the
WCAG 2.0/2.1/2.2 A/AA tags.

## Keyboard-navigation tests

Each enumerated flow has committed keyboard tests asserting:

- **Tab order** follows visual/logical order through all interactive controls.
- **Focus traps** keep focus inside open dialogs and restore focus to the
  trigger on close.
- **Visible focus** is present on every focusable control (no `outline: none`
  without a replacement indicator).
- **Activation** works with Enter/Space, and Escape dismisses dialogs.

## Plain-language copy rules for error-mapper copy

Copy produced by the typed contract-error mapper (see
`docs/escrow-error-messages.md`) must satisfy:

- Plain language: short sentences, no developer jargon, no raw error codes or
  stack traces shown to users.
- State what happened and what to do next; every transient class offers a
  retry affordance.
- No blame, no all-caps, no unexplained acronyms.
- Announcements use polite live regions; retry controls have accessible names.

## Scope

This is an automated baseline, not a full WCAG audit. Axe's color-contrast
rule is incomplete in jsdom because canvas rendering is unavailable; the page
badge's computed text and background colors are checked separately against
the 4.5:1 AA threshold. The test also cannot assess general visual layout,
real-browser rendering, or complete keyboard and screen-reader behavior.
Screen-reader script certification is out of scope. Manually verify keyboard
operation, visible focus, and contrast in a browser when adding views.
