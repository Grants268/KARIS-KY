"""Unit tests for the fail-fast configuration layer.

Covers:
  * every validation rule in ``backend/config.py``
  * the full valid configuration set for each row of the environment matrix
    (local, testnet, mainnet)
  * a one-to-one consistency check between ``docs/DEPLOYMENT_ENVIRONMENTS.md``
    and the keys declared by the config module
"""

from __future__ import annotations

import os
import re
import sys
from pathlib import Path

import pytest

# Make ``backend`` importable regardless of the pytest invocation directory.
BACKEND_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = BACKEND_DIR.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import config as config_module  # noqa: E402
from config import (  # noqa: E402
    ConfigError,
    Environment,
    load_config,
    validate_config,
)

DOC_PATH = REPO_ROOT / "docs" / "DEPLOYMENT_ENVIRONMENTS.md"

TESTNET_PASSPHRASE = "Test SDF Network ; September 2015"
MAINNET_PASSPHRASE = "Public Global Stellar Network ; September 2015"

VALID_CONTRACT_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM"
VALID_CONTRACT_ID_2 = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBS7K"


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def base_env(**overrides: str) -> dict[str, str]:
    """A minimal, fully valid local-environment mapping."""
    env = {
        "APP_ENV": "local",
        "STELLAR_NETWORK": "local",
        "STELLAR_RPC_URL": "http://localhost:8000/soroban/rpc",
        "STELLAR_NETWORK_PASSPHRASE": "Standalone Network ; February 2017",
        "CORS_ORIGINS": "http://localhost:5173",
        "CONTRACT_ID_PATTERN": r"^C[A-Z2-7]{55}$",
    }
    env.update(overrides)
    return env


def matrix_env(environment: str) -> dict[str, str]:
    """The full valid set of variables for a given matrix row."""
    if environment == "local":
        return base_env()
    if environment == "testnet":
        return base_env(
            APP_ENV="testnet",
            STELLAR_NETWORK="testnet",
            STELLAR_RPC_URL="https://soroban-testnet.stellar.org",
            STELLAR_NETWORK_PASSPHRASE=TESTNET_PASSPHRASE,
            CORS_ORIGINS="https://app.example.com,https://staging.example.com",
        )
    if environment == "mainnet":
        return base_env(
            APP_ENV="mainnet",
            STELLAR_NETWORK="mainnet",
            STELLAR_RPC_URL="https://soroban.stellar.org",
            STELLAR_NETWORK_PASSPHRASE=MAINNET_PASSPHRASE,
            CORS_ORIGINS="https://app.example.com",
        )
    raise AssertionError(f"unknown matrix row: {environment}")


# ---------------------------------------------------------------------------
# Full valid set per environment matrix row
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("environment", ["local", "testnet", "mainnet"])
def test_full_valid_set_per_matrix_row(environment: str) -> None:
    cfg = load_config(matrix_env(environment))
    assert cfg.app_env.value == environment
    assert cfg.stellar_network.value == environment
    assert cfg.stellar_rpc_url.startswith("http")
    assert cfg.stellar_network_passphrase
    assert cfg.cors_origins
    assert cfg.contract_id_pattern


@pytest.mark.parametrize("environment", ["local", "testnet", "mainnet"])
def test_matrix_row_has_no_errors(environment: str) -> None:
    errors = validate_config(matrix_env(environment))
    assert errors == [], f"unexpected errors for {environment}: {errors}"


# ---------------------------------------------------------------------------
# Presence validation
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "missing",
    [
        "APP_ENV",
        "STELLAR_NETWORK",
        "STELLAR_RPC_URL",
        "STELLAR_NETWORK_PASSPHRASE",
        "CORS_ORIGINS",
        "CONTRACT_ID_PATTERN",
    ],
)
def test_missing_required_variable_is_reported(missing: str) -> None:
    env = base_env()
    env.pop(missing)
    errors = validate_config(env)
    assert any(missing in err for err in errors), errors


def test_missing_multiple_variables_are_itemized() -> None:
    env = base_env()
    env.pop("STELLAR_RPC_URL")
    env.pop("CORS_ORIGINS")
    errors = validate_config(env)
    assert len(errors) >= 2
    assert any("STELLAR_RPC_URL" in e for e in errors)
    assert any("CORS_ORIGINS" in e for e in errors)


def test_load_config_raises_config_error_with_report() -> None:
    env = base_env()
    env.pop("STELLAR_RPC_URL")
    with pytest.raises(ConfigError) as excinfo:
        load_config(env)
    report = str(excinfo.value)
    assert "STELLAR_RPC_URL" in report


# ---------------------------------------------------------------------------
# Shape validation
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("value", ["", "   "])
def test_blank_values_are_rejected(value: str) -> None:
    errors = validate_config(base_env(STELLAR_RPC_URL=value))
    assert any("STELLAR_RPC_URL" in e for e in errors)


@pytest.mark.parametrize(
    "url",
    [
        "not-a-url",
        "ftp://example.com",
        "localhost:8000",
        "http://",
    ],
)
def test_rpc_url_shape(url: str) -> None:
    errors = validate_config(base_env(STELLAR_RPC_URL=url))
    assert any("STELLAR_RPC_URL" in e for e in errors), errors


@pytest.mark.parametrize(
    "url",
    [
        "http://localhost:8000/soroban/rpc",
        "https://soroban-testnet.stellar.org",
        "https://soroban.stellar.org/",
    ],
)
def test_rpc_url_accepts_valid_shapes(url: str) -> None:
    errors = validate_config(base_env(STELLAR_RPC_URL=url))
    assert not any("STELLAR_RPC_URL" in e for e in errors), errors


def test_unknown_app_env_is_rejected() -> None:
    errors = validate_config(base_env(APP_ENV="production"))
    assert any("APP_ENV" in e for e in errors), errors


def test_unknown_stellar_network_is_rejected() -> None:
    errors = validate_config(base_env(STELLAR_NETWORK="futurenet"))
    assert any("STELLAR_NETWORK" in e for e in errors), errors


@pytest.mark.parametrize(
    "origins",
    [
        "not a url",
        "ftp://example.com",
        "http://",
        "https://example.com,not a url",
    ],
)
def test_cors_origins_shape(origins: str) -> None:
    errors = validate_config(base_env(CORS_ORIGINS=origins))
    assert any("CORS_ORIGINS" in e for e in errors), errors


def test_cors_origins_accepts_comma_separated_list() -> None:
    errors = validate_config(
        base_env(CORS_ORIGINS="http://localhost:5173,https://app.example.com")
    )
    assert not any("CORS_ORIGINS" in e for e in errors), errors


@pytest.mark.parametrize(
    "pattern",
    [
        "",
        "C[A-Z2-7]{55}",  # unanchored
        "^C[A-Z2-7]{55}$",  # valid
    ],
)
def test_contract_id_pattern_shape(pattern: str) -> None:
    errors = validate_config(base_env(CONTRACT_ID_PATTERN=pattern))
    if pattern == "^C[A-Z2-7]{55}$":
        assert not any("CONTRACT_ID_PATTERN" in e for e in errors), errors
    else:
        assert any("CONTRACT_ID_PATTERN" in e for e in errors), errors


def test_contract_id_pattern_must_compile() -> None:
    errors = validate_config(base_env(CONTRACT_ID_PATTERN="^C[A-Z2-7]{55}$("))
    assert any("CONTRACT_ID_PATTERN" in e for e in errors), errors


def test_contract_id_pattern_matches_valid_ids() -> None:
    cfg = load_config(base_env())
    assert re.match(cfg.contract_id_pattern, VALID_CONTRACT_ID)
    assert re.match(cfg.contract_id_pattern, VALID_CONTRACT_ID_2)


# ---------------------------------------------------------------------------
# Mutual consistency: network passphrase vs RPC URL
# ---------------------------------------------------------------------------


def test_testnet_passphrase_with_mainnet_rpc_is_rejected() -> None:
    env = base_env(
        APP_ENV="testnet",
        STELLAR_NETWORK="testnet",
        STELLAR_RPC_URL="https://soroban.stellar.org",
        STELLAR_NETWORK_PASSPHRASE=TESTNET_PASSPHRASE,
    )
    errors = validate_config(env)
    assert any(
        "STELLAR_NETWORK_PASSPHRASE" in e or "STELLAR_RPC_URL" in e for e in errors
    ), errors


def test_mainnet_passphrase_with_testnet_rpc_is_rejected() -> None:
    env = base_env(
        APP_ENV="mainnet",
        STELLAR_NETWORK="mainnet",
        STELLAR_RPC_URL="https://soroban-testnet.stellar.org",
        STELLAR_NETWORK_PASSPHRASE=MAINNET_PASSPHRASE,
    )
    errors = validate_config(env)
    assert any(
        "STELLAR_NETWORK_PASSPHRASE" in e or "STELLAR_RPC_URL" in e for e in errors
    ), errors


def test_network_passphrase_mismatch_with_network_name_is_rejected() -> None:
    env = base_env(
        APP_ENV="testnet",
        STELLAR_NETWORK="testnet",
        STELLAR_RPC_URL="https://soroban-testnet.stellar.org",
        STELLAR_NETWORK_PASSPHRASE=MAINNET_PASSPHRASE,
    )
    errors = validate_config(env)
    assert any("STELLAR_NETWORK_PASSPHRASE" in e for e in errors), errors


def test_app_env_must_agree_with_stellar_network() -> None:
    env = base_env(APP_ENV="testnet", STELLAR_NETWORK="local")
    errors = validate_config(env)
    assert any(
        "APP_ENV" in e or "STELLAR_NETWORK" in e for e in errors
    ), errors


def test_mainnet_requires_https_rpc() -> None:
    env = base_env(
        APP_ENV="mainnet",
        STELLAR_NETWORK="mainnet",
        STELLAR_RPC_URL="http://soroban.stellar.org",
        STELLAR_NETWORK_PASSPHRASE=MAINNET_PASSPHRASE,
    )
    errors = validate_config(env)
    assert any("STELLAR_RPC_URL" in e for e in errors), errors


def test_mainnet_rejects_wildcard_cors() -> None:
    env = base_env(
        APP_ENV="mainnet",
        STELLAR_NETWORK="mainnet",
        STELLAR_RPC_URL="https://soroban.stellar.org",
        STELLAR_NETWORK_PASSPHRASE=MAINNET_PASSPHRASE,
        CORS_ORIGINS="*",
    )
    errors = validate_config(env)
    assert any("CORS_ORIGINS" in e for e in errors), errors


# ---------------------------------------------------------------------------
# Environment parsing / defaults
# ---------------------------------------------------------------------------


def test_environment_enum_values() -> None:
    assert {e.value for e in Environment} == {"local", "testnet", "mainnet"}


def test_load_config_reads_from_environ(monkeypatch: pytest.MonkeyPatch) -> None:
    for key, value in matrix_env("testnet").items():
        monkeypatch.setenv(key, value)
    cfg = load_config()
    assert cfg.app_env is Environment.TESTNET
    assert cfg.stellar_network is Environment.TESTNET


def test_load_config_ignores_unrelated_environ(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for key, value in matrix_env("local").items():
        monkeypatch.setenv(key, value)
    monkeypatch.setenv("SOME_UNRELATED_VAR", "whatever")
    cfg = load_config()
    assert cfg.app_env is Environment.LOCAL


def test_config_error_report_is_itemized() -> None:
    env = base_env(STELLAR_RPC_URL="not-a-url", CORS_ORIGINS="not a url")
    with pytest.raises(ConfigError) as excinfo:
        load_config(env)
    report = str(excinfo.value)
    assert "STELLAR_RPC_URL" in report
    assert "CORS_ORIGINS" in report


# ---------------------------------------------------------------------------
# Documentation <-> config module one-to-one check
# ---------------------------------------------------------------------------


def _documented_keys() -> set[str]:
    text = DOC_PATH.read_text(encoding="utf-8")
    return set(re.findall(r"`([A-Z][A-Z0-9_]{2,})`", text))


def test_docs_file_exists() -> None:
    assert DOC_PATH.is_file(), f"missing {DOC_PATH}"


def test_docs_matrix_matches_config_keys_one_to_one() -> None:
    documented = _documented_keys()
    declared = set(config_module.CONFIG_KEYS)
    missing_in_docs = declared - documented
    extra_in_docs = {
        k
        for k in documented - declared
        if k in config_module.KNOWN_ENV_KEYS or k.startswith(("STELLAR_", "APP_", "CORS_", "CONTRACT_"))
    }
    assert not missing_in_docs, (
        f"config keys missing from {DOC_PATH.name}: {sorted(missing_in_docs)}"
    )
    assert not extra_in_docs, (
        f"documented keys not declared by config module: {sorted(extra_in_docs)}"
    )


@pytest.mark.parametrize("environment", ["local", "testnet", "mainnet"])
def test_docs_contains_matrix_row(environment: str) -> None:
    text = DOC_PATH.read_text(encoding="utf-8")
    assert re.search(rf"\b{environment}\b", text, re.IGNORECASE), (
        f"matrix row for {environment!r} not documented"
    )


def test_no_ad_hoc_environ_reads_outside_config_module() -> None:
    """Acceptance criterion: no os.environ.get defaults outside config.py."""
    offenders: list[str] = []
    for path in BACKEND_DIR.rglob("*.py"):
        if path.name == "config.py":
            continue
        if "tests" in path.parts:
            continue
        source = path.read_text(encoding="utf-8")
        if re.search(r"os\.environ(\.get)?\s*[\[(]", source):
            offenders.append(str(path.relative_to(REPO_ROOT)))
    assert not offenders, f"ad hoc env reads found: {offenders}"