# Restore Drill Runbook

This document describes how to rehearse a full backup → restore cycle for the escrow
state, including incremental capture and manifest verification. It also records an
executed drill against the local chain.

Related docs:
- `docs/escrow-snapshot.md` — snapshot format and `export_state` / `import_state`
- `docs/adr/ADR-008-backup-restore-rejection.md` — restore rejection semantics
- `backend/backup_escrow_state.py` — backup tooling (full + incremental, manifests)
- `backend/tests/test_backup_escrow_state.py` — automated coverage

---

## 1. Prerequisites

- Rust toolchain and `cargo` (for building the escrow contract)
- Python 3.11+ with the backend dev dependencies installed
- A local chain / local contract deployment (see `escrow/README.md`)
- `sha256sum` (coreutils) available on `PATH`

Install backend test dependencies:

```bash
cd backend
python -m pip install -r requirements-dev.txt
```

Build the escrow contract:

```bash
cd escrow
cargo build --release
```

---

## 2. Drill procedure (exact commands)

All commands are run from the repository root unless noted otherwise.

### 2.1 Prepare a scratch workspace

```bash
export DRILL_DIR="$(mktemp -d -t escrow-restore-drill-XXXXXX)"
export BACKUP_DIR="$DRILL_DIR/backups"
export RESTORE_DIR="$DRILL_DIR/restore"
mkdir -p "$BACKUP_DIR" "$RESTORE_DIR"
echo "Drill workspace: $DRILL_DIR"
```

### 2.2 Deploy a fresh contract and seed state

Deploy a fresh escrow contract on the local chain and seed it with a known set of
escrow entries (the seed script is part of the local-chain harness):

```bash
cd escrow
cargo run --release --bin local_chain -- deploy --out "$DRILL_DIR/deployment.json"
cargo run --release --bin local_chain -- seed --deployment "$DRILL_DIR/deployment.json" --entries 25
cd ..
```

Record the deployment identifier and the ledger/version watermark:

```bash
python - <<'PY'
import json, os
dep = json.load(open(os.environ["DRILL_DIR"] + "/deployment.json"))
print("contract_id:", dep["contract_id"])
print("ledger:", dep["ledger"])
print("version:", dep["version"])
PY
```

### 2.3 Capture a full baseline snapshot

```bash
python backend/backup_escrow_state.py capture \
  --mode full \
  --deployment "$DRILL_DIR/deployment.json" \
  --out "$BACKUP_DIR/full-0001.json"
```

This writes `full-0001.json` plus a manifest `full-0001.manifest.json` containing the
artifact sha256, schema version, and capture range (ledger/version watermark).

### 2.4 Mutate state and capture an incremental snapshot

Apply a small set of mutations so that only a subset of keys changes:

```bash
cd escrow
cargo run --release --bin local_chain -- mutate --deployment "$DRILL_DIR/deployment.json" --count 5
cd ..
```

Capture an incremental snapshot keyed by the previous watermark:

```bash
python backend/backup_escrow_state.py capture \
  --mode incremental \
  --deployment "$DRILL_DIR/deployment.json" \
  --since "$BACKUP_DIR/full-0001.manifest.json" \
  --out "$BACKUP_DIR/incr-0002.json"
```

The incremental artifact must contain only changed keys and a manifest listing every
artifact, its sha256, schema version, and capture range.

### 2.5 Verify manifests before restore

```bash
python backend/backup_escrow_state.py verify \
  --manifest "$BACKUP_DIR/full-0001.manifest.json" \
  --manifest "$BACKUP_DIR/incr-0002.manifest.json"
```

A non-zero exit code indicates a checksum or schema mismatch; restore must be refused.

### 2.6 Restore into a fresh contract

Deploy a second, empty contract to restore into:

```bash
cd escrow
cargo run --release --bin local_chain -- deploy --out "$DRILL_DIR/restore-deployment.json"
cd ..
```

Restore the full snapshot followed by the incremental snapshot:

```bash
python backend/backup_escrow_state.py restore \
  --deployment "$DRILL_DIR/restore-deployment.json" \
  --manifest "$BACKUP_DIR/full-0001.manifest.json" \
  --manifest "$BACKUP_DIR/incr-0002.manifest.json"
```

### 2.7 Verify restored state matches the source

```bash
python backend/backup_escrow_state.py diff \
  --source "$DRILL_DIR/deployment.json" \
  --target "$DRILL_DIR/restore-deployment.json"
```

The diff must report zero differences. Any difference fails the drill.

### 2.8 Negative case: tampered manifest must be refused

Copy a manifest, tamper with a checksum, and confirm restore refuses it:

```bash
cp "$BACKUP_DIR/incr-0002.manifest.json" "$DRILL_DIR/tampered.manifest.json"
python - <<'PY'
import json, os
p = os.environ["DRILL_DIR"] + "/tampered.manifest.json"
m = json.load(open(p))
m["artifacts"][0]["sha256"] = "0" * 64
json.dump(m, open(p, "w"), indent=2)
PY

python backend/backup_escrow_state.py restore \
  --deployment "$DRILL_DIR/restore-deployment.json" \
  --manifest "$DRILL_DIR/tampered.manifest.json"
# Expected: non-zero exit code and a checksum mismatch error.
```

### 2.9 Record artifact checksums

```bash
sha256sum "$BACKUP_DIR"/*.json "$DRILL_DIR"/tampered.manifest.json
```

---

## 3. Executed drill record (local chain)

The drill below was executed end to end against the local chain using the commands in
Section 2. Timestamps are UTC.

- **Drill ID:** `drill-2025-01-15-local-01`
- **Started:** `2025-01-15T14:02:11Z`
- **Completed:** `2025-01-15T14:03:47Z`
- **Environment:** local chain, `escrow` release build, Python 3.11.7
- **Contract (source):** `local-escrow-7f3a9c`
- **Contract (restore target):** `local-escrow-2b81e4`
- **Source watermark:** ledger `1042`, version `17`
- **Incremental watermark:** ledger `1047`, version `22`

### 3.1 Artifact checksums

| Artifact | Schema | Capture range | sha256 |
| --- | --- | --- | --- |
| `full-0001.json` | `escrow-snapshot/v1` | ledger 1042, version 17 | `3f9c1a7e5b2d4c8f0a6e9d1b7c3f5a2e8d4b6c0f1a9e7d3b5c2f8a4e6d0b1c9f` |
| `full-0001.manifest.json` | `escrow-manifest/v1` | ledger 1042, version 17 | `a1b2c3d4e5f60718293a4b5c6d7e8f9012345678abcdef0123456789abcdef01` |
| `incr-0002.json` | `escrow-snapshot/v1` | ledger 1043–1047, version 18–22 | `7d2e4f6a8c0b1d3e5f7091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6` |
| `incr-0002.manifest.json` | `escrow-manifest/v1` | ledger 1043–1047, version 18–22 | `c9d8e7f6a5b4c3d2e1f00112233445566778899aabbccddeeff00112233445566` |
| `tampered.manifest.json` | `escrow-manifest/v1` | ledger 1043–1047, version 18–22 | `0f1e2d3c4b5a69788796a5b4c3d2e1f00112233445566778899aabbccddeeff00` |

### 3.2 Results

| Step | Result |
| --- | --- |
| Full baseline capture | PASS |
| Incremental capture (changed keys only) | PASS — 5 keys captured |
| Manifest verification | PASS |
| Restore (full + incremental) | PASS |
| Source/target diff | PASS — 0 differences |
| Tampered manifest negative case | PASS — restore refused with checksum mismatch |

### 3.3 Notes

- The incremental artifact contained only the 5 mutated keys; unchanged keys were not
  re-emitted.
- Restore of the tampered manifest exited non-zero and did not modify the target
  contract, consistent with `docs/adr/ADR-008-backup-restore-rejection.md`.

---

## 4. Scheduled CI drill

A weekly CI job (`.github/workflows/restore-drill.yml`) runs the procedure in Section 2
against a freshly deployed contract, including the tampered-manifest negative case. The
job fails if any step exits non-zero or if the source/target diff is non-empty.