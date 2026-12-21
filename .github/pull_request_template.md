## Summary

<!-- One paragraph: what this PR does and why. -->

Fixes # <!-- issue number, if applicable -->

---

## Pre-merge checklist

Before requesting review, confirm each item. Leave unchecked items with a
brief explanation of why they don't apply.

**CI gates (run locally before opening — see [CONTRIBUTING.md](../CONTRIBUTING.md#4-test-tiers))**

- [ ] `cargo fmt -p karis_ky_escrow -- --check` — zero diff
- [ ] `cargo clippy -p karis_ky_escrow -- -D warnings` — zero warnings
- [ ] `cargo clippy -p karis_ky_escrow --all-targets -- -D warnings` — zero warnings
- [ ] `cargo build` — clean
- [ ] `cargo test` — all pass
- [ ] `cargo llvm-cov --features testutils --fail-under-lines 95 --summary-only -p karis_ky_escrow` — ≥ 95%
- [ ] `cd docs && npm test` — no new failures (pre-existing: 4)

**Drift gates (manual — see [CONTRIBUTING.md](../CONTRIBUTING.md#5-drift-gates-a-pr-must-keep-green))**

- [ ] New or changed entrypoints reflected in `README.md` entrypoint table
- [ ] New or changed `#[contractevent]` structs reflected in `docs/EVENT_SCHEMA.md` (catalog + topic/data layout)
- [ ] New or changed `EscrowError` codes reflected in `docs/escrow-error-messages.md`
- [ ] `Cargo.lock` diff is intentional; dependency policy followed (`docs/escrow-dependency-policy.md`)
- [ ] `SCHEMA_VERSION` bumped if `InvoiceEscrow` layout or any existing `DataKey` shape changed

**Design**

- [ ] ADR added or updated for any significant design decision (`docs/adr/`)

---

## Test coverage

<!-- Briefly: which test files were added or changed, and what they cover. -->

---

## Notes for reviewers

<!-- Anything a reviewer should pay particular attention to. -->
