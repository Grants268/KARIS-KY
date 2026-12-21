#!/usr/bin/env python3
"""
Validate SDK type and method coverage against the contract spec.

This script ensures that all public contract methods and types exposed in the
WASM artifact are represented in the TypeScript SDK, and that the generated
client surface stays in sync with the spec in both directions:

  * every spec entrypoint has a generated method, and
  * every generated method resolves against the spec.

It detects when contract changes are not reflected in the SDK, preventing
silent ABI drift.

Usage:
  python3 scripts/validate_sdk_coverage.py \\
    --spec sdk-ts/spec.json \\
    --client sdk-ts/src/client.ts \\
    --types sdk-ts/src/types.ts \\
    [--generated sdk-ts/src/generated/client.ts]

Exit codes:
  0 - All methods and types are covered
  1 - Missing methods or types in SDK, or generated surface drift
  2 - Error reading files
"""

import argparse
import difflib
import json
import re
import sys
from pathlib import Path
from typing import Set, Dict, List, Optional


def load_spec(spec_path: Path) -> dict:
    """Load and parse the contract specification."""
    try:
        with open(spec_path, "r") as f:
            return json.load(f)
    except Exception as e:
        print(f"ERROR: Failed to load spec {spec_path}: {e}", file=sys.stderr)
        raise


def read_file(path: Path) -> str:
    """Read file content."""
    try:
        with open(path, "r") as f:
            return f.read()
    except Exception as e:
        print(f"ERROR: Failed to read {path}: {e}", file=sys.stderr)
        raise


def extract_spec_methods(spec: dict) -> Dict[str, Dict]:
    """Extract method names from spec."""
    methods = {}
    
    # Entrypoints (state-mutating)
    for ep in spec.get("entrypoints", []):
        name = ep.get("name")
        if name:
            methods[name] = {"type": "entrypoint", "returns": ep.get("returns")}
    
    # Read-only entrypoints
    for ep in spec.get("read_only_entrypoints", []):
        name = ep.get("name")
        if name:
            methods[name] = {"type": "read_only", "returns": ep.get("returns")}
    
    return methods


def extract_spec_types(spec: dict) -> Set[str]:
    """Extract type names from spec."""
    types = set()
    
    # Collect types from entrypoint parameters and returns
    def collect_types_from_value(val):
        if isinstance(val, dict):
            for k, v in val.items():
                if k == "type" and isinstance(v, str):
                    # Extract custom types (not primitives)
                    if not v.startswith("Vec") and not v.startswith("Option") and \
                       v not in ("i128", "u64", "i64", "u32", "bool", "String", "Address", "Bytes"):
                        types.add(v)
                collect_types_from_value(v)
        elif isinstance(val, list):
            for item in val:
                collect_types_from_value(item)
    
    for ep in spec.get("entrypoints", []) + spec.get("read_only_entrypoints", []):
        collect_types_from_value(ep.get("params", []))
        collect_types_from_value(ep.get("returns", {}))
    
    return types


def extract_sdk_methods(client_content: str) -> Set[str]:
    """Extract method names defined in the SDK client."""
    methods = set()
    
    # Match async method definitions: "async methodName(...)"
    pattern = r'async\s+(\w+)\s*\('
    matches = re.findall(pattern, client_content)
    methods.update(matches)
    
    return methods


def extract_generated_methods(generated_content: str) -> Set[str]:
    """Extract method names from the generated client surface.

    The generator emits one method per spec entrypoint. Methods are matched
    both as `async name(` and as plain `name(` declarations so the check works
    regardless of whether the generated surface is async.
    """
    methods = set()
    for pattern in (r'async\s+(\w+)\s*\(', r'^\s*(\w+)\s*\(', r'^\s*(\w+)\s*:\s*\('):
        methods.update(re.findall(pattern, generated_content, flags=re.MULTILINE))
    return methods


def render_expected_methods(spec_methods: Dict[str, Dict]) -> str:
    """Render the expected generated method surface for diffing."""
    lines = []
    for name in sorted(spec_methods):
        info = spec_methods[name]
        lines.append(f"{name} ({info['type']})")
    return "\n".join(lines)


def render_actual_methods(methods: Set[str]) -> str:
    """Render the actual generated method surface for diffing."""
    return "\n".join(sorted(methods))


def report_diff(expected: str, actual: str, label: str) -> None:
    """Print an actionable unified diff between expected and actual."""
    diff = difflib.unified_diff(
        expected.splitlines(),
        actual.splitlines(),
        fromfile=f"spec:{label}",
        tofile=f"generated:{label}",
        lineterm="",
    )
    print(f"\n❌ {label} drift detected:", file=sys.stderr)
    for line in diff:
        print(f"   {line}", file=sys.stderr)
    print(
        "\nTo fix, regenerate the SDK surface:\n"
        "   python3 scripts/generate_sdk.py --spec sdk-ts/spec.json --out sdk-ts/src/generated",
        file=sys.stderr,
    )


def extract_sdk_types(types_content: str) -> Set[str]:
    """Extract type names defined in the SDK types file."""
    types = set()
    
    # Match exported interface/type definitions
    pattern = r'export\s+(?:interface|type|enum)\s+(\w+)'
    matches = re.findall(pattern, types_content)
    types.update(matches)
    
    return types


def main():
    parser = argparse.ArgumentParser(
        description="Validate SDK coverage against contract spec"
    )
    parser.add_argument(
        "--spec",
        type=Path,
        required=True,
        help="Path to spec.json"
    )
    parser.add_argument(
        "--client",
        type=Path,
        required=True,
        help="Path to client.ts"
    )
    parser.add_argument(
        "--types",
        type=Path,
        required=True,
        help="Path to types.ts"
    )
    parser.add_argument(
        "--generated",
        type=Path,
        default=None,
        help="Path to the generated client surface (defaults to <client dir>/generated/client.ts)"
    )
    
    args = parser.parse_args()
    
    # Load spec
    try:
        spec = load_spec(args.spec)
    except Exception:
        return 2
    
    # Read SDK files
    try:
        client_content = read_file(args.client)
        types_content = read_file(args.types)
    except Exception:
        return 2
    
    # Resolve generated surface path
    generated_path: Optional[Path] = args.generated
    if generated_path is None:
        generated_path = args.client.parent / "generated" / "client.ts"
    
    generated_content: Optional[str] = None
    if generated_path.exists():
        try:
            generated_content = read_file(generated_path)
        except Exception:
            return 2
    
    # Extract methods and types
    spec_methods = extract_spec_methods(spec)
    spec_types = extract_spec_types(spec)
    sdk_methods = extract_sdk_methods(client_content)
    sdk_types = extract_sdk_types(types_content)
    
    # Check coverage
    missing_methods = set(spec_methods.keys()) - sdk_methods
    missing_types = spec_types - sdk_types
    
    # Report
    status = 0
    
    if missing_methods:
        print(f"\n❌ Missing SDK methods ({len(missing_methods)}):", file=sys.stderr)
        for method in sorted(missing_methods):
            method_info = spec_methods[method]
            print(f"   - {method} ({method_info['type']})", file=sys.stderr)
        status = 1
    
    if missing_types:
        print(f"\n❌ Missing SDK types ({len(missing_types)}):", file=sys.stderr)
        for type_name in sorted(missing_types):
            print(f"   - {type_name}", file=sys.stderr)
        status = 1
    
    # Bidirectional completeness of the generated surface against the spec.
    if generated_content is None:
        print(
            f"\n❌ Generated client surface not found at {generated_path}.",
            file=sys.stderr,
        )
        print(
            "To fix, regenerate the SDK surface:\n"
            "   python3 scripts/generate_sdk.py --spec sdk-ts/spec.json --out sdk-ts/src/generated",
            file=sys.stderr,
        )
        status = 1
    else:
        generated_methods = extract_generated_methods(generated_content)
        spec_method_names = set(spec_methods.keys())
        
        # Direction 1: every spec entrypoint has a generated method.
        missing_generated = spec_method_names - generated_methods
        # Direction 2: every generated method resolves against the spec.
        unknown_generated = generated_methods - spec_method_names
        
        if missing_generated or unknown_generated:
            report_diff(
                render_expected_methods(spec_methods),
                render_actual_methods(generated_methods),
                "generated client surface",
            )
            if missing_generated:
                print(
                    f"\n   Missing generated methods ({len(missing_generated)}): "
                    + ", ".join(sorted(missing_generated)),
                    file=sys.stderr,
                )
            if unknown_generated:
                print(
                    f"\n   Generated methods not in spec ({len(unknown_generated)}): "
                    + ", ".join(sorted(unknown_generated)),
                    file=sys.stderr,
                )
            status = 1
    
    if status == 0:
        print(
            f"✅ SDK coverage OK: {len(sdk_methods)} methods, {len(sdk_types)} types, "
            f"generated surface in sync with spec",
            file=sys.stderr
        )
    else:
        print(
            f"\nTo fix, add the missing methods and types to the SDK and regenerate "
            f"the generated surface.",
            file=sys.stderr
        )
    
    return status


if __name__ == "__main__":
    sys.exit(main())
