# Contributing to karis-ky

This guide covers everything you need to go from a fresh clone to a passing
PR: toolchain setup, local stack, test commands for each tier, the gates CI
enforces, and the branch and PR conventions the project uses.

> **Verification status (2025-07-11):**
> Node/OpenAPI commands executed and confirmed: `npm test` passes 47 tests,
> 4 pre-existing failures (Node 24.22.2, Python 3.14.2).
> Rust commands (`cargo fmt`, `clippy`, `build`, `test`, `llvm-cov`, WASM build)
> were sourced from and cross-checked against `.github/workflows/ci.yml` and
> `escrow/LOCAL_REPRODUCTION.md` — not executed here (Rust not installed in
> this environment). Before this guide is marked accepted per the project
> acceptance criteria, a maintainer should run the full Rust command sequence
> on a clean clone and record the toolchain version and output here.

---

## Table of contents

1. [Prerequisites](#1-prerequisites)
2. [Get the code](#2-get-the-code)
3. [Local stack](#3-local-stack)
4. [Test tiers](#4-test-tiers)
5. [Drift gates a PR must keep green](#5-drift-gates-a-pr-must-keep-green)
6. [Branch and PR conventions](#6-branch-and-pr-conventions)
7. [Issue and label taxonomy](#7-issue-and-label-taxonomy)
8. [Out of scope](#8-out-of-scope)

---

## 1. Prerequisites

### Rust toolchain (required for all contract work)

Install Rust via [rustup](https://rustup.rs/), then add the components CI
needs:

```bash
# Minimum tested stable version: 1.70. CI runs the current stable release.
rustup toolchain install stable
rustup component add rustfmt clippy llvm-tools-preview
```

Add both build targets — the native target for `cargo test` and WASM for the
contract binary:

```bash
# Used by cargo test, clippy, and llvm-cov:
rustup target add x86_64-unknown-linux-gnu   # or your host triple

# Used by the WASM build step:
rustup target add wasm32v1-none
```

> **Note on WASM target names:** CI uses `wasm32-unknown-unknown` for the
> WASM build step (see `.github/workflows/ci.yml`). `wasm32v1-none` is the
> target recommended in the README for production WASM artifacts. Both produce
> a valid `.wasm`; use `wasm32v1-none` for release builds and check that your
> installed `rustup` version supports it (`rustup target add wasm32v1-none`).

Install `cargo-llvm-cov` for the coverage gate:

```bash
cargo install cargo-llvm-cov
# Or use the CI shortcut (taiki-e/install-action@cargo-llvm-cov) in your own workflow.
```

### Node.js (required for OpenAPI schema tests)

Node 18 or later. The project was verified with Node 24.22.2. Install via
[nvm](https://github.com/nvm-sh/nvm) or your OS package manager.

Install docs-test dependencies once after cloning:

```bash
cd docs && npm install && cd ..
```

### Python 3 (required only if running the backend stub)

Python 3.8 or later. The backend in `backend/server.py` has no external
dependencies.

### Stellar CLI (optional — deployment and contract interaction only)

Not required for `cargo test` or CI. Install from
[Stellar developer docs](https://developers.stellar.org/docs/tools/soroban-cli/stellar-cli)
when you need to deploy or invoke contracts against Testnet/Mainnet. See
[`docs/OPERATOR_RUNBOOK.md`](docs/OPERATOR_RUNBOOK.md) for the deployment
runbook.

---

## 2. Get the code

```bash
git clone https://github.com/karis-ky/KARIS-KY.git
cd KARIS-KY
```

`Cargo.lock` is committed and must stay committed. CI and all contributors
must run against the same resolved dependency graph. See
[`docs/escrow-dependency-policy.md`](docs/escrow-dependency-policy.md) for
the full dependency update process.

---

## 3. Local stack

### Contract crate only (the typical contributor path)

No script required. From the workspace root:

```bash
cargo build            # compile native + all workspace members
cargo test             # run all tests (native, with testutils feature activated automatically for dev-deps)
```

### WASM build

```bash
rustup target add wasm32v1-none
cargo build --target wasm32v1-none --release -p karis_ky_escrow
# Artifact: target/wasm32v1-none/release/karis_ky_escrow.wasm
```

### OpenAPI schema tests

```bash
cd docs
npm install            # first time only
npm test
```

Expected output: 47 passing, 4 failing. The 4 failures are pre-existing
schema drift between `openapi.yaml` and the test fixtures (`InvoiceEscrow`
requires `buyer_address` and `is_paid` that the fixtures don't supply). Do
not introduce new failures; fixing existing ones is welcome.

### Backend stub (optional)

```bash
python3 backend/server.py
# Serves on http://127.0.0.1:8000
```

No install step — no external Python dependencies.

---

## 4. Test tiers

Run these in order before opening a PR. All commands run from the workspace
root unless noted.

### Fast: format and lint

```bash
cargo fmt -p karis_ky_escrow -- --check
cargo clippy -p karis_ky_escrow -- -D warnings
cargo clippy -p karis_ky_escrow --all-targets -- -D warnings
```

> **Workspace-root `fmt` caveat:** running `cargo fmt --all -- --check` from
> the workspace root may emit "multiple workspace roots found" because
> `escrow/` has its own `Cargo.toml`. Use the `-p karis_ky_escrow` flag shown
> above, or `cd escrow && cargo fmt -- --check`. See
> [`escrow/LOCAL_REPRODUCTION.md`](escrow/LOCAL_REPRODUCTION.md) for more
> detail.

### Standard: build and test

```bash
cargo build
cargo test
```

This runs all tests in `escrow/src/tests/` plus the proptest-based invariants
in `escrow/src/tests/properties.rs`. Each test creates its own fresh `Env`;
there is no shared state between tests.

**Ignored tests:** a small number of tests are marked `#[ignore]` while edge
cases are investigated (8 funding-cap tests, 1 external-calls test, 1
integration test). Run them explicitly when working on those areas:

```bash
cargo test -- --ignored
```

### Slow: coverage gate

```bash
cargo llvm-cov \
  --features testutils \
  --fail-under-lines 95 \
  --summary-only \
  -p karis_ky_escrow
```

The gate requires ≥ 95% line coverage on `karis_ky_escrow`. Test scaffolding
(`src/tests/*`, `**/*_test.rs`, `tests/*`) is excluded from measurement via
`[workspace.metadata.cargo-llvm-cov]` in `Cargo.toml`.

Alternatively, run from the `escrow/` directory:

```bash
cd escrow
cargo llvm-cov --features testutils --fail-under-lines 95 --summary-only
```

### Fuzz / property tests

Proptest runs automatically as part of `cargo test` — no separate command
needed. Regression cases are committed to
`escrow/proptest-regressions/test.txt` and replay automatically.

To run only the property tests:

```bash
cargo test properties --lib
```

To run a specific proptest for more cases (the default is 256):

```bash
PROPTEST_CASES=1000 cargo test properties --lib
```

### OpenAPI schema gate

```bash
cd docs && npm test
```

Must not introduce new failures beyond the 4 pre-existing ones.

### Integration test script

`test_compile.sh` is a shell script that runs a subset of named integration
tests with `--nocapture` output. It is a development aid, not a CI gate:

```bash
bash test_compile.sh
```

---

## 5. Drift gates a PR must keep green

CI runs on every push to `main` and every PR targeting `main`
(`.github/workflows/ci.yml`). A PR cannot merge if any of these fail.

| Gate | Command | Threshold |
|---|---|---|
| Format | `cargo fmt -p karis_ky_escrow -- --check` | Zero diff |
| Lint | `cargo clippy -p karis_ky_escrow -- -D warnings` | Zero warnings |
| All-targets lint | `cargo clippy -p karis_ky_escrow --all-targets -- -D warnings` | Zero warnings |
| Build | `cargo build` | Clean |
| Tests | `cargo test` | All pass |
| WASM build | `cargo build --target wasm32-unknown-unknown --release -p karis_ky_escrow` | Clean |
| Coverage | `cargo llvm-cov --features testutils --fail-under-lines 95 --summary-only -p karis_ky_escrow` | ≥ 95% lines |

In addition to CI, a PR is expected to satisfy these doc-level consistency
checks (reviewed manually or via the linked tools):

**Spec drift** — if `escrow/src/lib.rs` changes any event struct, update
[`docs/EVENT_SCHEMA.md`](docs/EVENT_SCHEMA.md) in the same PR. The event
schema changelog at the bottom of that document tracks changes by date and
version.

**Event-schema drift** — if you add or change a `#[contractevent]`, update
the catalog table and the topic/data layout section in `docs/EVENT_SCHEMA.md`.
Indexers depend on this document; silent drift breaks downstream consumers.

**Generated docs** — if you add, remove, or rename a public entrypoint or
`EscrowError` code, update the entrypoint table in `README.md` and the error
reference in [`docs/escrow-error-messages.md`](docs/escrow-error-messages.md).
Error codes are append-only; never renumber or reuse a code.

**Coverage** — adding new logic without tests that hold the ≥ 95% line gate
will fail CI. Write tests in the relevant file under `escrow/src/tests/`
before the PR is opened.

**`Cargo.lock`** — committed and reviewed for every dependency change. Use a
dedicated dependency branch for routine updates. See
[`docs/escrow-dependency-policy.md`](docs/escrow-dependency-policy.md) for
the update cadence and emergency bump process.

**OpenAPI schema** — if `docs/openapi.yaml` changes, run `cd docs && npm test`
and confirm no new failures are introduced.

---

## 6. Branch and PR conventions

### Branch names

| Type | Pattern | Example |
|---|---|---|
| Feature | `feat/<short-description>` | `feat/allowlist-batch-entrypoint` |
| Bug fix | `fix/<short-description>` | `fix/claim-lock-off-by-one` |
| Dependency update | `deps/<crate-or-package>-<version>` | `deps/soroban-sdk-25.1` |
| Documentation | `docs/<short-description>` | `docs/event-schema-v5` |
| Hotfix | `hotfix/<short-description>` | `hotfix/deps-soroban-critical` |
| ADR | `adr/<number>-<title>` | `adr/008-allowlist-batch` |

Branch off `main`. Do not branch off another feature branch unless you are
stacking a dependent change and document that explicitly in the PR description.

### PR checklist (from `.github/pull_request_template.md` when present)

Before marking a PR ready for review:

- [ ] All CI gates pass locally (run the full sequence in §4 above).
- [ ] New or changed entrypoints are reflected in the README entrypoint table.
- [ ] New or changed events are reflected in `docs/EVENT_SCHEMA.md`.
- [ ] New or changed error codes are reflected in `docs/escrow-error-messages.md`.
- [ ] `Cargo.lock` diff is intentional and reviewed.
- [ ] ADRs updated or new ADR added for any significant design decision.
- [ ] `docs/openapi.yaml` changes do not introduce new `npm test` failures.

### Commit messages

Use the imperative mood in the subject line, 72 characters or fewer. Reference
the relevant issue number when one exists (`Fixes #123`, `Refs #456`).

```
feat(escrow): add batch allowlist entrypoint

- Introduces set_investors_allowlisted for up to MAX_INVESTOR_ALLOWLIST_BATCH addresses.
- Emits one InvestorAllowlistChanged event per address in input order.
- Updates EVENT_SCHEMA.md and README entrypoint table.

Fixes #301
```

### Schema version and storage changes

Any change to `InvoiceEscrow` layout, `DataKey` variant names, or existing
stored type shapes requires a `SCHEMA_VERSION` bump and either a migration
path in `migrate` or explicit "redeploy required" documentation. Additive-only
changes (new `DataKey` variants read with `.unwrap_or(default)`) do not
require a bump. See the README schema version changelog and
[`docs/adr/ADR-007-storage-key-evolution.md`](docs/adr/ADR-007-storage-key-evolution.md).

---

## 7. Issue and label taxonomy

The project uses GitHub Issues for tracking bugs, features, and maintenance
work. Labels group and prioritize issues.

**Core label groups:**

| Group | Labels | Use |
|---|---|---|
| Type | `bug`, `enhancement`, `documentation`, `deps` | What kind of work |
| Area | `contract`, `tests`, `docs`, `ci`, `api` | Which part of the codebase |
| Severity | `critical`, `high`, `low` | Impact or urgency |
| Status | `needs-triage`, `blocked`, `duplicate`, `wontfix` | Workflow state |

When opening an issue:

- Use a title that states the problem or feature as a complete phrase.
- Link to the relevant source file, entrypoint, error code, or ADR.
- For bugs: include the failing command, error output, and your toolchain
  version (`rustc --version`, `cargo --version`).
- For dependency risk: open with `severity` and affected version range before
  writing any code (see the emergency bump process in
  [`docs/escrow-dependency-policy.md`](docs/escrow-dependency-policy.md)).

Triage automation (if configured) labels new issues `needs-triage`
automatically. Maintainers apply the type and area labels during triage.

For the full label list and triage workflow, see the repository's
[Labels page](../../labels) and
[`docs/escrow-dependency-policy.md`](docs/escrow-dependency-policy.md) §5
(emergency bump triage).

---

## 8. Out of scope

The following are **not** addressed in this guide by design:

- **Code-of-conduct policy** — adoption decisions are outside the scope of
  this guide.
- **Token economics expansion** — fee-on-transfer, rebasing, and hook tokens
  are explicitly unsupported. Opening issues or PRs to expand token support
  requires a new ADR. See
  [`docs/ESCROW_TOKEN_INTEGRATION_CHECKLIST.md`](docs/ESCROW_TOKEN_INTEGRATION_CHECKLIST.md).
- **Production deployment** — covered entirely in
  [`docs/OPERATOR_RUNBOOK.md`](docs/OPERATOR_RUNBOOK.md).
- **Indexer integration** — covered in
  [`docs/escrow-indexer.md`](docs/escrow-indexer.md) and
  [`docs/EVENT_SCHEMA.md`](docs/EVENT_SCHEMA.md).
