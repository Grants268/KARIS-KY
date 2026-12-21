#!/usr/bin/env python3
"""
backup_escrow_state.py — Off-chain point-in-time snapshot of karis-ky escrow state.

Queries all read-only entrypoints via the Stellar/Soroban RPC and writes a
timestamped JSON file.  No contract auth is required; no on-chain storage is
consumed.

Why off-chain?
  On-chain restore_from_backup is rejected (see docs/adr/ADR-008-backup-restore-rejection.md).
  State snapshots belong in the operator's backup infrastructure, not in
  contract storage.

Retention policy:
  Snapshot files are named:
      escrow_backup_<contract_id_prefix>_seq<ledger>_<utc_timestamp>.json
  Prune old files with standard filesystem tooling or object-storage lifecycle
  rules.  The script does not auto-prune.

Usage:
    python3 backup_escrow_state.py \\
        --rpc-url  https://soroban-testnet.stellar.org \\
        --contract CXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX \\
        --network-passphrase "Test SDF Network ; September 2015" \\
        [--investors GADDR1 GADDR2 ...] \\
        [--output-dir ./backups]

Dependencies:
    stellar-sdk >= 11.0.0   (pip install stellar-sdk)

    Install: pip install "stellar-sdk>=11.0.0"
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import sys
from datetime import datetime, timezone
from typing import Any

try:
    from .contract_version import (
        UnsupportedContractVersionError,
        check_contract_version,
    )
    from .config import load_config, ConfigError
except ImportError:
    from contract_version import (
        UnsupportedContractVersionError,
        check_contract_version,
    )
    from config import load_config, ConfigError

# ---------------------------------------------------------------------------
# Optional stellar-sdk import — fail with a clear message if missing.
# ---------------------------------------------------------------------------
try:
    from stellar_sdk import SorobanServer, Network
    from stellar_sdk.soroban_rpc import GetLatestLedgerResponse
    from stellar_sdk.xdr import SCVal
    import stellar_sdk.scval as scval
except ImportError:
    print(
        "ERROR: stellar-sdk not installed.\n"
        "       Run: pip install 'stellar-sdk>=11.0.0'",
        file=sys.stderr,
    )
    sys.exit(1)


# ---------------------------------------------------------------------------
# Soroban RPC helpers
# ---------------------------------------------------------------------------

def _invoke_read(
    server: SorobanServer,
    contract_id: str,
    function_name: str,
    args: list[SCVal] | None = None,
    network_passphrase: str = Network.TESTNET_NETWORK_PASSPHRASE,
) -> Any:
    """
    Simulate a read-only contract call and return the decoded Python value.

    Raises RuntimeError on RPC or simulation failure.
    """
    from stellar_sdk import Keypair, TransactionBuilder, Account
    from stellar_sdk.contract import ContractClient

    # Use a throw-away keypair for simulation — no auth or signing needed.
    source_keypair = Keypair.random()
    source_account = Account(source_keypair.public_key, sequence=0)

    client = ContractClient(contract_id, server.server_url, network_passphrase)
    result = client.invoke(
        function_name,
        args or [],
        source=source_keypair.public_key,
    )
    return result


def _safe_invoke(
    server: SorobanServer,
    contract_id: str,
    fn: str,
    args: list[SCVal] | None = None,
    network_passphrase: str = Network.TESTNET_NETWORK_PASSPHRASE,
) -> Any:
    """Invoke and return result, or None on any error (graceful degradation)."""
    try:
        return _invoke_read(server, contract_id, fn, args, network_passphrase)
    except Exception as exc:  # noqa: BLE001
        return {"__error": str(exc)}


# ---------------------------------------------------------------------------
# Snapshot builder
# ---------------------------------------------------------------------------

def build_snapshot(
    server: SorobanServer,
    contract_id: str,
    network_passphrase: str,
    investor_addresses: list[str],
) -> dict[str, Any]:
    """
    Query all read-only escrow entrypoints and return a snapshot dict.

    The snapshot is intentionally read-only: it captures observable state
    without requiring any admin or SME authorization.
    """
    inv = lambda fn, args=None: _safe_invoke(  # noqa: E731
        server, contract_id, fn, args, network_passphrase
    )

    # Contract startup safety gate: do not interpret state until get_version()
    # proves this backend understands the deployed storage schema.
    version = inv("get_version")
    if isinstance(version, dict) and "__error" in version:
        raise RuntimeError(
            f"Could not read escrow contract version: {version['__error']}"
        )
    try:
        check_contract_version(lambda: version)
    except UnsupportedContractVersionError:
        raise

    # ------------------------------------------------------------------
    # Core escrow state
    # ------------------------------------------------------------------
    escrow = inv("get_escrow")
    legal_hold = inv("get_legal_hold")
    snapshot = inv("get_funding_close_snapshot")
    unique_funder_count = inv("get_unique_funder_count")
    escrow_summary = inv("get_escrow_summary")

    # ------------------------------------------------------------------
    # Immutable config (set once at init)
    # ------------------------------------------------------------------
    funding_token = inv("get_funding_token")
    treasury = inv("get_treasury")
    registry_ref = inv("get_registry_ref")
    min_contribution_floor = inv("get_min_contribution_floor")
    max_unique_investors_cap = inv("get_max_unique_investors_cap")
    distributed_principal = inv("get_distributed_principal")
    has_maturity_lock = inv("has_maturity_lock")

    # ------------------------------------------------------------------
    # Attestations
    # ------------------------------------------------------------------
    primary_attestation = inv("get_primary_attestation_hash")
    attestation_log = inv("get_attestation_append_log")

    # ------------------------------------------------------------------
    # SME collateral metadata
    # ------------------------------------------------------------------
    sme_collateral = inv("get_sme_collateral_commitment")

    # ------------------------------------------------------------------
    # Per-investor state (for each supplied address)
    # ------------------------------------------------------------------
    investor_data: dict[str, dict[str, Any]] = {}
    for addr in investor_addresses:
        addr_scval = scval.to_address(addr)
        investor_data[addr] = {
            "contribution": inv("get_contribution", [addr_scval]),
            "investor_yield_bps": inv("get_investor_yield_bps", [addr_scval]),
            "investor_claim_not_before": inv(
                "get_investor_claim_not_before", [addr_scval]
            ),
            "is_investor_claimed": inv("is_investor_claimed", [addr_scval]),
            "is_investor_refunded": inv("is_investor_refunded", [addr_scval]),
            "is_investor_allowlisted": inv("is_investor_allowlisted", [addr_scval]),
            "compute_investor_payout": inv("compute_investor_payout", [addr_scval]),
        }

    return {
        "escrow": escrow,
        "schema_version": version,
        "legal_hold": legal_hold,
        "has_maturity_lock": has_maturity_lock,
        "funding_close_snapshot": snapshot,
        "unique_funder_count": unique_funder_count,
        "escrow_summary": escrow_summary,
        "funding_token": funding_token,
        "treasury": treasury,
        "registry_ref": registry_ref,
        "min_contribution_floor": min_contribution_floor,
        "max_unique_investors_cap": max_unique_investors_cap,
        "distributed_principal": distributed_principal,
        "primary_attestation_hash": primary_attestation,
        "attestation_append_log": attestation_log,
        "sme_collateral_commitment": sme_collateral,
        "investors": investor_data,
    }


# ---------------------------------------------------------------------------
# Consistency check
# ---------------------------------------------------------------------------

def check_snapshot_consistency(snap: dict[str, Any]) -> list[str]:
    """
    Return a list of warning strings for any detectable inconsistencies.

    This is a best-effort sanity check for use before a planned upgrade — NOT
    a substitute for on-chain invariant enforcement.
    """
    warnings: list[str] = []

    escrow = snap.get("escrow") or {}
    if isinstance(escrow, dict) and "__error" not in escrow:
        status = escrow.get("status")
        funded_amount = escrow.get("funded_amount", 0)
        distributed = snap.get("distributed_principal")
        if isinstance(distributed, int) and isinstance(funded_amount, int):
            if distributed > funded_amount:
                warnings.append(
                    f"distributed_principal ({distributed}) > funded_amount "
                    f"({funded_amount}): possible accounting drift"
                )
        if status in (2, 3) and funded_amount == 0:
            warnings.append(
                f"escrow status={status} (settled/withdrawn) but funded_amount=0"
            )

    legal_hold = snap.get("legal_hold")
    if legal_hold is True:
        warnings.append(
            "Legal hold is ACTIVE — all state-changing entrypoints are blocked"
        )

    return warnings


# ---------------------------------------------------------------------------
# File output
# ---------------------------------------------------------------------------

def _canonical_snapshot_json(snap: dict[str, Any]) -> str:
    """Return a deterministic JSON representation used for integrity checks."""
    return json.dumps(
        snap,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        default=str,
    )


def _snapshot_checksum(snap: dict[str, Any]) -> str:
    return hashlib.sha256(_canonical_snapshot_json(snap).encode("utf-8")).hexdigest()


def export_snapshot(
    snap: dict[str, Any],
    contract_id: str,
    ledger_sequence: int,
    captured_at_utc: str | None = None,
) -> dict[str, Any]:
    """Build a snapshot envelope with a checksum for integrity validation."""
    captured_at_utc = captured_at_utc or datetime.now(timezone.utc).strftime(
        "%Y%m%dT%H%M%SZ"
    )
    return {
        "_meta": {
            "tool": "backup_escrow_state.py",
            "contract_id": contract_id,
            "ledger_sequence": ledger_sequence,
            "captured_at_utc": captured_at_utc,
            "checksum_sha256": _snapshot_checksum(snap),
            "note": (
                "Read-only snapshot. Not a rollback artefact. "
                "See docs/adr/ADR-008-backup-restore-rejection.md."
            ),
        },
        "state": snap,
    }


def write_snapshot(
    snap: dict[str, Any],
    contract_id: str,
    ledger_sequence: int,
    output_dir: str,
) -> str:
    """Write snapshot to a timestamped JSON file and return the path."""
    os.makedirs(output_dir, exist_ok=True)
    now_utc = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    contract_prefix = contract_id[:8]
    filename = (
        f"escrow_backup_{contract_prefix}_seq{ledger_sequence}_{now_utc}.json"
    )
    filepath = os.path.join(output_dir, filename)

    output = export_snapshot(snap, contract_id, ledger_sequence, now_utc)

    with open(filepath, "w", encoding="utf-8") as fh:
        json.dump(output, fh, indent=2, default=str)

    return filepath


def validate_snapshot_integrity(document: dict[str, Any] | str) -> dict[str, Any]:
    """
    Validate a snapshot envelope and return its state.

    Raises ValueError for malformed or corrupted backups.
    """
    if isinstance(document, str):
        try:
            with open(document, "r", encoding="utf-8") as fh:
                document = json.load(fh)
        except json.JSONDecodeError as exc:
            raise ValueError(f"corrupted backup: invalid JSON: {exc}") from exc
        except OSError as exc:
            raise ValueError(f"unable to read backup: {exc}") from exc

    if not isinstance(document, dict):
        raise ValueError("corrupted backup: snapshot root must be a JSON object")

    meta = document.get("_meta")
    state = document.get("state")
    if not isinstance(meta, dict):
        raise ValueError("corrupted backup: missing or invalid _meta")
    if not isinstance(state, dict):
        raise ValueError("corrupted backup: missing or invalid state")
    if meta.get("tool") != "backup_escrow_state.py":
        raise ValueError("corrupted backup: unexpected or missing tool identifier")

    checksum = meta.get("checksum_sha256")
    if not isinstance(checksum, str) or len(checksum) != 64:
        raise ValueError("corrupted backup: missing or invalid checksum")

    actual = _snapshot_checksum(state)
    if not hmac.compare_digest(actual, checksum.lower()):
        raise ValueError("corrupted backup: snapshot checksum mismatch")

    return state


def import_snapshot(source: str | dict[str, Any]) -> dict[str, Any]:
    """Load and validate a snapshot from a JSON file or envelope."""
    if isinstance(source, dict):
        document = source
    elif isinstance(source, str):
        try:
            with open(source, "r", encoding="utf-8") as fh:
                document = json.load(fh)
        except json.JSONDecodeError as exc:
            raise ValueError(f"corrupted backup: invalid JSON: {exc}") from exc
        except OSError as exc:
            raise ValueError(f"unable to read backup: {exc}") from exc
    else:
        raise ValueError("corrupted backup: unsupported snapshot source")

    return validate_snapshot_integrity(document)


# Common read/load names make the integrity API convenient for tooling and tests.
read_snapshot = import_snapshot
load_snapshot = import_snapshot


# ---------------------------------------------------------------------------
# Incremental capture + manifest support
# ---------------------------------------------------------------------------

MANIFEST_SCHEMA_VERSION = 1
MANIFEST_FILENAME = "manifest.json"


def _artifact_sha256(path: str) -> str:
    """Return the sha256 hex digest of a file's raw bytes."""
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _flatten_state(state: dict[str, Any], prefix: str = "") -> dict[str, Any]:
    """Flatten a nested snapshot state into dotted key -> value pairs."""
    flat: dict[str, Any] = {}
    for key, value in state.items():
        dotted = f"{prefix}.{key}" if prefix else str(key)
        if isinstance(value, dict):
            flat.update(_flatten_state(value, dotted))
        else:
            flat[dotted] = value
    return flat


def _unflatten_state(flat: dict[str, Any]) -> dict[str, Any]:
    """Inverse of _flatten_state: rebuild nested dicts from dotted keys."""
    root: dict[str, Any] = {}
    for dotted, value in flat.items():
        parts = dotted.split(".")
        cursor = root
        for part in parts[:-1]:
            cursor = cursor.setdefault(part, {})
        cursor[parts[-1]] = value
    return root


def diff_snapshot_state(
    previous: dict[str, Any] | None,
    current: dict[str, Any],
) -> dict[str, Any]:
    """
    Return only the keys whose values changed between two snapshot states.

    Keys present in ``previous`` but absent from ``current`` are recorded with
    a ``None`` value so a restore can clear them.
    """
    if previous is None:
        return current
    prev_flat = _flatten_state(previous)
    curr_flat = _flatten_state(current)
    changed: dict[str, Any] = {}
    for key, value in curr_flat.items():
        if key not in prev_flat or prev_flat[key] != value:
            changed[key] = value
    for key in prev_flat:
        if key not in curr_flat:
            changed[key] = None
    return _unflatten_state(changed)


def load_manifest(output_dir: str) -> dict[str, Any] | None:
    """Load the manifest from ``output_dir`` if present, else return None."""
    path = os.path.join(output_dir, MANIFEST_FILENAME)
    if not os.path.exists(path):
        return None
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def write_manifest(output_dir: str, manifest: dict[str, Any]) -> str:
    """Persist a manifest to ``output_dir`` and return its path."""
    os.makedirs(output_dir, exist_ok=True)
    path = os.path.join(output_dir, MANIFEST_FILENAME)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, indent=2, sort_keys=True, default=str)
    return path


def build_manifest_entry(
    filepath: str,
    ledger_sequence: int,
    schema_version: Any,
    capture_range: dict[str, Any],
    mode: str,
) -> dict[str, Any]:
    """Build a manifest entry describing a single snapshot artifact."""
    return {
        "artifact": os.path.basename(filepath),
        "sha256": _artifact_sha256(filepath),
        "schema_version": schema_version,
        "ledger_sequence": ledger_sequence,
        "capture_range": capture_range,
        "mode": mode,
    }


def update_manifest(
    output_dir: str,
    entry: dict[str, Any],
) -> dict[str, Any]:
    """Append/replace an artifact entry in the manifest and persist it."""
    manifest = load_manifest(output_dir) or {
        "manifest_schema_version": MANIFEST_SCHEMA_VERSION,
        "artifacts": [],
    }
    artifacts = [
        a for a in manifest.get("artifacts", [])
        if a.get("artifact") != entry["artifact"]
    ]
    artifacts.append(entry)
    manifest["artifacts"] = artifacts
    manifest["updated_at_utc"] = datetime.now(timezone.utc).strftime(
        "%Y%m%dT%H%M%SZ"
    )
    write_manifest(output_dir, manifest)
    return manifest


def verify_manifest(output_dir: str) -> dict[str, Any]:
    """
    Verify every artifact listed in the manifest against its recorded sha256.

    Raises ValueError on any missing artifact, checksum mismatch, or malformed
    manifest.  Returns the manifest on success.
    """
    manifest = load_manifest(output_dir)
    if manifest is None:
        raise ValueError("manifest missing: no manifest.json in backup directory")
    if not isinstance(manifest, dict):
        raise ValueError("manifest malformed: root must be a JSON object")
    if manifest.get("manifest_schema_version") != MANIFEST_SCHEMA_VERSION:
        raise ValueError(
            "manifest malformed: unsupported manifest_schema_version "
            f"{manifest.get('manifest_schema_version')!r}"
        )
    artifacts = manifest.get("artifacts")
    if not isinstance(artifacts, list) or not artifacts:
        raise ValueError("manifest malformed: no artifacts listed")

    for entry in artifacts:
        if not isinstance(entry, dict):
            raise ValueError("manifest malformed: artifact entry must be an object")
        name = entry.get("artifact")
        expected = entry.get("sha256")
        if not isinstance(name, str) or not isinstance(expected, str):
            raise ValueError("manifest malformed: artifact entry missing name/sha256")
        path = os.path.join(output_dir, name)
        if not os.path.exists(path):
            raise ValueError(f"manifest verification failed: missing artifact {name}")
        actual = _artifact_sha256(path)
        if not hmac.compare_digest(actual, expected.lower()):
            raise ValueError(
                f"manifest verification failed: checksum mismatch for {name}"
            )
    return manifest


def restore_from_manifest(output_dir: str) -> dict[str, Any]:
    """
    Verify the manifest, then reconstruct the latest full state from the
    recorded artifacts (applying incremental diffs in ledger order).

    Raises ValueError if the manifest or any artifact fails verification.
    """
    manifest = verify_manifest(output_dir)
    entries = sorted(
        manifest["artifacts"],
        key=lambda e: (e.get("ledger_sequence", 0), e.get("artifact", "")),
    )
    state: dict[str, Any] = {}
    for entry in entries:
        path = os.path.join(output_dir, entry["artifact"])
        with open(path, "r", encoding="utf-8") as fh:
            document = json.load(fh)
        snap_state = validate_snapshot_integrity(document)
        if entry.get("mode") == "incremental":
            flat = _flatten_state(state)
            flat.update(_flatten_state(snap_state))
            state = _unflatten_state(flat)
        else:
            state = snap_state
    return state


def write_incremental_snapshot(
    snap: dict[str, Any],
    contract_id: str,
    ledger_sequence: int,
    output_dir: str,
    previous_state: dict[str, Any] | None,
    previous_ledger: int | None,
) -> tuple[str, dict[str, Any]]:
    """
    Write an incremental snapshot containing only changed keys and update the
    manifest.  Returns (filepath, manifest_entry).
    """
    os.makedirs(output_dir, exist_ok=True)
    now_utc = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    contract_prefix = contract_id[:8]
    filename = (
        f"escrow_backup_{contract_prefix}_seq{ledger_sequence}_{now_utc}"
        "_incremental.json"
    )
    filepath = os.path.join(output_dir, filename)

    delta = diff_snapshot_state(previous_state, snap)
    output = export_snapshot(delta, contract_id, ledger_sequence, now_utc)
    output["_meta"]["mode"] = "incremental"
    output["_meta"]["capture_range"] = {
        "from_ledger": previous_ledger,
        "to_ledger": ledger_sequence,
    }

    with open(filepath, "w", encoding="utf-8") as fh:
        json.dump(output, fh, indent=2, default=str)

    entry = build_manifest_entry(
        filepath=filepath,
        ledger_sequence=ledger_sequence,
        schema_version=snap.get("schema_version"),
        capture_range={
            "from_ledger": previous_ledger,
            "to_ledger": ledger_sequence,
        },
        mode="incremental",
    )
    update_manifest(output_dir, entry)
    return filepath, entry


# ---------------------------------------------------------------------------
# CLI entry point
# ---------------------------------------------------------------------------

def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description="Off-chain point-in-time snapshot of karis-ky escrow state.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    p.add_argument(
        "--rpc-url",
        required=True,
        help="Soroban RPC endpoint, e.g. https://soroban-testnet.stellar.org",
    )
    p.add_argument(
        "--contract",
        required=True,
        dest="contract_id",
        help="Bech32 / StrKey contract address (C...)",
    )
    p.add_argument(
        "--network-passphrase",
        default=Network.TESTNET_NETWORK_PASSPHRASE,
        help=(
            "Stellar network passphrase. "
            "Defaults to testnet. "
            "Use 'Public Global Stellar Network ; September 2015' for mainnet."
        ),
    )
    p.add_argument(
        "--investors",
        nargs="*",
        default=[],
        metavar="GADDR",
        help="Optional list of investor Stellar addresses to include per-investor state for.",
    )
    p.add_argument(
        "--output-dir",
        default="./backups",
        help="Directory to write snapshot JSON files (created if absent). Default: ./backups",
    )
    p.add_argument(
        "--stdout",
        action="store_true",
        help="Print the snapshot JSON to stdout instead of writing a file.",
    )
    p.add_argument(
        "--incremental",
        action="store_true",
        help=(
            "Capture only keys changed since the previous snapshot recorded in "
            "the output directory's manifest."
        ),
    )
    p.add_argument(
        "--verify-manifest",
        action="store_true",
        help="Verify the manifest in --output-dir and exit (no RPC calls).",
    )
    p.add_argument(
        "--restore",
        action="store_true",
        help=(
            "Verify the manifest in --output-dir and reconstruct the latest "
            "state (no RPC calls)."
        ),
    )
    return p.parse_args()


def main() -> None:
    args = parse_args()

    # Fail-fast configuration validation for RPC/network settings.
    try:
        cfg = load_config(
            overrides={
                "rpc_url": args.rpc_url,
                "network_passphrase": args.network_passphrase,
            }
        )
    except ConfigError as exc:
        print(f"ERROR: invalid configuration:\n{exc}", file=sys.stderr)
        sys.exit(2)

    if args.verify_manifest:
        try:
            verify_manifest(args.output_dir)
        except ValueError as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            sys.exit(1)
        print("✓ Manifest verified.", file=sys.stderr)
        return

    if args.restore:
        try:
            state = restore_from_manifest(args.output_dir)
        except ValueError as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            sys.exit(1)
        json.dump(state, sys.stdout, indent=2, default=str)
        print()
        return

    print(f"Connecting to RPC: {cfg.rpc_url}", file=sys.stderr)
    server = SorobanServer(cfg.rpc_url)

    # Fetch latest ledger for provenance metadata.
    try:
        latest: GetLatestLedgerResponse = server.get_latest_ledger()
        ledger_seq = latest.sequence
    except Exception as exc:  # noqa: BLE001
        print(f"WARNING: could not fetch latest ledger: {exc}", file=sys.stderr)
        ledger_seq = 0

    print(
        f"Snapshotting contract {args.contract_id} at ledger ~{ledger_seq}",
        file=sys.stderr,
    )

    snap = build_snapshot(
        server=server,
        contract_id=args.contract_id,
        network_passphrase=cfg.network_passphrase,
        investor_addresses=args.investors,
    )

    warnings = check_snapshot_consistency(snap)
    if warnings:
        print("\n⚠️  Consistency warnings:", file=sys.stderr)
        for w in warnings:
            print(f"   - {w}", file=sys.stderr)
    else:
        print("✓ Consistency check passed.", file=sys.stderr)

    if args.stdout:
        output = {
            "_meta": {
                "tool": "backup_escrow_state.py",
                "contract_id": args.contract_id,
                "ledger_sequence": ledger_seq,
                "note": (
                    "Read-only snapshot. Not a rollback artefact. "
                    "See docs/adr/ADR-008-backup-restore-rejection.md."
                ),
            },
            "state": snap,
        }
        json.dump(output, sys.stdout, indent=2, default=str)
        print()
    elif args.incremental:
        manifest = load_manifest(args.output_dir)
        previous_state = None
        previous_ledger = None
        if manifest and manifest.get("artifacts"):
            try:
                previous_state = restore_from_manifest(args.output_dir)
                previous_ledger = max(
                    a.get("ledger_sequence", 0) for a in manifest["artifacts"]
                )
            except ValueError as exc:
                print(f"ERROR: cannot load previous snapshot: {exc}", file=sys.stderr)
                sys.exit(1)
        filepath, entry = write_incremental_snapshot(
            snap=snap,
            contract_id=args.contract_id,
            ledger_sequence=ledger_seq,
            output_dir=args.output_dir,
            previous_state=previous_state,
            previous_ledger=previous_ledger,
        )
        print(
            f"✓ Incremental snapshot written to: {filepath} "
            f"(sha256={entry['sha256']})",
            file=sys.stderr,
        )
    else:
        filepath = write_snapshot(snap, args.contract_id, ledger_seq, args.output_dir)
        entry = build_manifest_entry(
            filepath=filepath,
            ledger_sequence=ledger_seq,
            schema_version=snap.get("schema_version"),
            capture_range={"from_ledger": ledger_seq, "to_ledger": ledger_seq},
            mode="full",
        )
        update_manifest(args.output_dir, entry)
        print(f"✓ Snapshot written to: {filepath}", file=sys.stderr)


if __name__ == "__main__":
    main()
