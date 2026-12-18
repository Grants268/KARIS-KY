#!/usr/bin/env python3
"""
Generate or update the SDK spec (spec.json) from the built WASM contract.

This script extracts the contract specification from the WASM artifact's metadata
and generates a machine-readable SDK interface file. Used in CI to detect and
prevent ABI drift between the contract source and committed SDK artifacts.

Usage:
  python3 scripts/generate_spec.py \\
    --wasm target/wasm32-unknown-unknown/release/karis_ky_escrow.wasm \\
    --output sdk-ts/spec.json

Exit codes:
  0 - Success
  1 - Error reading WASM or generating spec
  2 - Generated spec differs from existing spec (use --force to overwrite)
"""

import argparse
import difflib
import json
import sys
from pathlib import Path


def extract_spec_from_wasm(wasm_path: Path) -> dict:
    """
    Extract the contract specification from WASM metadata.
    
    In a real implementation, this would use Soroban SDK tools or custom parsing.
    For now, this is a placeholder that demonstrates the structure.
    
    Args:
        wasm_path: Path to the built WASM artifact
        
    Returns:
        Specification dictionary
    """
    if not wasm_path.exists():
        raise FileNotFoundError(f"WASM file not found: {wasm_path}")
    
    # NOTE: In a production system, you would:
    # 1. Use `stellar contract spec` command or Soroban SDK to extract metadata
    # 2. Parse the contract's const_metadata XDR section
    # 3. Deserialize to JSON
    
    # For now, return a minimal structure. In CI, this would call:
    # `stellar contract spec <wasm_path> --output json`
    
    print(f"INFO: Would extract spec from WASM: {wasm_path}", file=sys.stderr)
    
    # Placeholder: return empty spec structure
    # Real implementation uses stellar-cli or Soroban SDK
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "karis-ky Escrow Contract ABI",
        "description": "Machine-readable specification of the karis-ky escrow smart contract interface for SDK consumption. Auto-generated from contract source.",
        "contract": {
            "name": "LiquifactEscrow",
            "package": "karis_ky_escrow",
            "description": "Holds investor funds for an invoice until settlement on Stellar Soroban",
            "schema_version": 8,
            "interface_version": 1,
        },
        "entrypoints": [],
        "read_only_entrypoints": [],
        "error_codes": {"groups": {}, "codes": {}},
    }


def generate_spec(wasm_path: Path) -> dict:
    """Generate the full contract specification."""
    try:
        spec = extract_spec_from_wasm(wasm_path)
        return spec
    except Exception as e:
        print(f"ERROR: Failed to generate spec from {wasm_path}: {e}", file=sys.stderr)
        raise


def compare_specs(existing: dict, generated: dict) -> bool:
    """
    Compare two specs and return True if they differ.
    
    Args:
        existing: Existing spec dictionary
        generated: Generated spec dictionary
        
    Returns:
        True if specs differ, False if identical
    """
    return json.dumps(existing, sort_keys=True) != json.dumps(generated, sort_keys=True)


GENERATED_HEADER = """// AUTO-GENERATED FILE - DO NOT EDIT BY HAND.
// Generated from sdk-ts/spec.json by scripts/generate_spec.py
// Regenerate with: python3 scripts/generate_spec.py --client-dir sdk-ts/src
// Any manual edits will be overwritten and fail the CI drift check.
"""


def _ts_type_for_spec_type(spec_type) -> str:
    """Map a spec.json type descriptor to a TypeScript type string."""
    if spec_type is None:
        return "unknown"
    if isinstance(spec_type, str):
        mapping = {
            "u32": "number",
            "u64": "bigint",
            "i32": "number",
            "i64": "bigint",
            "u128": "bigint",
            "i128": "bigint",
            "bool": "boolean",
            "string": "string",
            "symbol": "string",
            "address": "string",
            "bytes": "Uint8Array",
            "void": "void",
        }
        return mapping.get(spec_type, "unknown")
    if isinstance(spec_type, dict):
        kind = spec_type.get("type") or spec_type.get("kind")
        if kind in ("option", "Option"):
            inner = spec_type.get("inner") or spec_type.get("value")
            return f"{_ts_type_for_spec_type(inner)} | null"
        if kind in ("vec", "Vec", "array"):
            inner = spec_type.get("inner") or spec_type.get("element")
            return f"Array<{_ts_type_for_spec_type(inner)}>"
        if kind in ("map", "Map"):
            key = spec_type.get("key")
            value = spec_type.get("value")
            return (
                f"Map<{_ts_type_for_spec_type(key)}, "
                f"{_ts_type_for_spec_type(value)}>"
            )
        if kind in ("struct", "enum", "union"):
            name = spec_type.get("name")
            if name:
                return name
        if "name" in spec_type:
            return str(spec_type["name"])
    return "unknown"


def _entrypoint_params(entry: dict) -> list:
    """Return the normalized parameter list for a spec entrypoint."""
    params = entry.get("params") or entry.get("inputs") or []
    normalized = []
    for p in params:
        if isinstance(p, dict):
            normalized.append(
                {
                    "name": p.get("name", "arg"),
                    "type": p.get("type", p.get("kind")),
                }
            )
        else:
            normalized.append({"name": "arg", "type": p})
    return normalized


def _entrypoint_result(entry: dict):
    """Return the normalized result type for a spec entrypoint."""
    if "result" in entry:
        return entry["result"]
    if "output" in entry:
        return entry["output"]
    if "returns" in entry:
        return entry["returns"]
    return "void"


def _all_entrypoints(spec: dict) -> list:
    """Collect all entrypoints (read-write and read-only) from a spec."""
    entries = []
    for key in ("entrypoints", "read_only_entrypoints"):
        for entry in spec.get(key) or []:
            if isinstance(entry, dict):
                entries.append(entry)
    return entries


def _method_name(entry: dict) -> str:
    """Return the camelCase method name for a spec entrypoint."""
    name = entry.get("name") or entry.get("method") or "unknown"
    parts = str(name).replace("-", "_").split("_")
    if not parts:
        return "unknown"
    return parts[0] + "".join(p[:1].upper() + p[1:] for p in parts[1:])


def render_generated_types(spec: dict) -> str:
    """Render the generated TypeScript types file from a spec."""
    lines = [GENERATED_HEADER, ""]
    lines.append("// Argument and result types for every contract entrypoint.")
    lines.append("")
    for entry in _all_entrypoints(spec):
        method = _method_name(entry)
        params = _entrypoint_params(entry)
        result = _entrypoint_result(entry)
        lines.append(f"export interface {method[0].upper() + method[1:]}Args {{")
        for p in params:
            lines.append(f"  {p['name']}: {_ts_type_for_spec_type(p['type'])};")
        lines.append("}")
        lines.append("")
        lines.append(
            f"export type {method[0].upper() + method[1:]}Result = "
            f"{_ts_type_for_spec_type(result)};"
        )
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def render_generated_client(spec: dict) -> str:
    """Render the generated TypeScript client method signatures from a spec."""
    lines = [GENERATED_HEADER, ""]
    lines.append("// Method signatures for every contract entrypoint.")
    lines.append("")
    lines.append("export interface GeneratedEscrowClient {")
    for entry in _all_entrypoints(spec):
        method = _method_name(entry)
        params = _entrypoint_params(entry)
        result = _entrypoint_result(entry)
        param_sig = ", ".join(
            f"{p['name']}: {_ts_type_for_spec_type(p['type'])}" for p in params
        )
        lines.append(
            f"  {method}({param_sig}): Promise<{_ts_type_for_spec_type(result)}>;"
        )
    lines.append("}")
    lines.append("")
    return "\n".join(lines)


def render_generated_constants(spec: dict) -> str:
    """Render the generated TypeScript constants file from a spec."""
    lines = [GENERATED_HEADER, ""]
    lines.append("// Constants derived from the contract specification.")
    lines.append("")
    contract = spec.get("contract") or {}
    lines.append(
        f"export const CONTRACT_NAME = {json.dumps(contract.get('name', ''))};"
    )
    lines.append(
        f"export const CONTRACT_PACKAGE = {json.dumps(contract.get('package', ''))};"
    )
    lines.append(
        "export const SCHEMA_VERSION = "
        f"{json.dumps(contract.get('schema_version', 0))};"
    )
    lines.append(
        "export const INTERFACE_VERSION = "
        f"{json.dumps(contract.get('interface_version', 0))};"
    )
    lines.append("")
    error_codes = spec.get("error_codes") or {}
    codes = error_codes.get("codes") or {}
    if codes:
        lines.append("export const ERROR_CODES = {")
        for name, code in sorted(codes.items()):
            lines.append(f"  {name}: {json.dumps(code)},")
        lines.append("} as const;")
        lines.append("")
    return "\n".join(lines)


def render_generated_files(spec: dict) -> dict:
    """Return a mapping of generated file name -> rendered contents."""
    return {
        "generated-types.ts": render_generated_types(spec),
        "generated-client.ts": render_generated_client(spec),
        "generated-constants.ts": render_generated_constants(spec),
    }


def _diff_text(old: str, new: str, name: str) -> str:
    """Return a unified diff between old and new file contents."""
    return "".join(
        difflib.unified_diff(
            old.splitlines(keepends=True),
            new.splitlines(keepends=True),
            fromfile=f"committed/{name}",
            tofile=f"generated/{name}",
        )
    )


def generate_client_files(spec_path: Path, client_dir: Path, check: bool) -> int:
    """
    Generate (or check) the typed client surface from spec.json.

    Returns 0 on success, 2 if drift is detected in --check mode.
    """
    try:
        with open(spec_path, "r") as f:
            spec = json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        print(f"ERROR: Failed to read spec {spec_path}: {e}", file=sys.stderr)
        return 1

    rendered = render_generated_files(spec)
    drift = False
    diffs = []

    for name, content in rendered.items():
        target = client_dir / name
        existing = target.read_text() if target.exists() else None
        if existing != content:
            drift = True
            diffs.append(_diff_text(existing or "", content, name))
            if not check:
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content)
                print(f"INFO: Wrote generated file {target}", file=sys.stderr)

    if check and drift:
        print(
            "ERROR: Generated client surface has drifted from "
            f"{spec_path}.\n"
            "       Run 'python3 scripts/generate_spec.py --client-dir "
            f"{client_dir}' to regenerate.\n",
            file=sys.stderr,
        )
        for d in diffs:
            print(d, file=sys.stderr)
        return 2

    return 0


def main():
    parser = argparse.ArgumentParser(
        description="Generate SDK spec.json from WASM contract metadata"
    )
    parser.add_argument(
        "--wasm",
        type=Path,
        required=True,
        help="Path to the built WASM artifact"
    )
    parser.add_argument(
        "--output",
        type=Path,
        required=True,
        help="Output path for spec.json"
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Overwrite existing spec without comparing"
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Only check if spec would change; do not write"
    )
    parser.add_argument(
        "--client-dir",
        type=Path,
        default=None,
        help=(
            "Directory to emit generated client/types/constants files into. "
            "When set, the typed client surface is generated from the spec."
        ),
    )
    parser.add_argument(
        "--spec",
        type=Path,
        default=None,
        help=(
            "Spec file to generate the typed client surface from. "
            "Defaults to --output when --client-dir is given."
        ),
    )
    
    args = parser.parse_args()

    # Standalone client-surface generation mode (no WASM required).
    if args.client_dir is not None:
        spec_path = args.spec or args.output
        return generate_client_files(spec_path, args.client_dir, args.check)

    # Generate spec from WASM
    try:
        generated_spec = generate_spec(args.wasm)
    except Exception as e:
        print(f"FATAL: {e}", file=sys.stderr)
        return 1
    
    # Check for drift if output exists
    if args.output.exists() and not args.force:
        try:
            with open(args.output, "r") as f:
                existing_spec = json.load(f)
            
            if compare_specs(existing_spec, generated_spec):
                if args.check:
                    print(
                        f"ERROR: Generated spec differs from {args.output}\n"
                        "       Contract ABI has drifted from the committed spec.\n"
                        "       Run 'python3 scripts/generate_spec.py' to update.",
                        file=sys.stderr
                    )
                    return 2
                else:
                    print(
                        f"WARN: Generated spec differs from {args.output}; "
                        "updating...",
                        file=sys.stderr
                    )
        except json.JSONDecodeError as e:
            print(f"ERROR: Existing spec is not valid JSON: {e}", file=sys.stderr)
            return 1
    
    # Write spec
    if not args.check:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with open(args.output, "w") as f:
            json.dump(generated_spec, f, indent=2)
        print(f"INFO: Wrote spec to {args.output}", file=sys.stderr)
    
    return 0


if __name__ == "__main__":
    sys.exit(main())
