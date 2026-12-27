#!/usr/bin/env python3
"""Canonical M0-19 CI gate list (the gate denominator).

Every permanent gate registered by M0-19 appears exactly once in ``GATES``.
The gate list is the denominator for the intentional-violation reproduction
tests in ``scripts/ci/test_ci_gates.py`` and for the CI documentation in
``docs/ci/CI_GATES.md``.
"""
from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class Gate:
    id: str
    title: str
    acceptance: str
    description: str
    blocking: bool = True


GATES: tuple[Gate, ...] = (
    Gate(
        id="v5-consistency",
        title="PRD consistency checker v5 (FAIL 0 / WARN 0)",
        acceptance="PRD-1 2/5, M0-19",
        description=(
            "python3 docs/prd/check_prd_consistency_v5.py docs/prd must print "
            "FAIL 0 / WARN 0 and exit 0. FAIL 0 is not closure evidence."
        ),
    ),
    Gate(
        id="inventory-generator",
        title="Inventory generator --check",
        acceptance="M0-05, M0-19",
        description=(
            "python3 docs/prd/gen_inventory.py --check exits 0 with generated "
            "INVENTORY.md matching the code."
        ),
    ),
    Gate(
        id="completeness",
        title="Inventory completeness (M0-05)",
        acceptance="M0-05, M0-19",
        description=(
            "The inventory checker proves frozen denominators, unmapped 0, "
            "duplicate declarations 0, and manifest diff 0."
        ),
    ),
    Gate(
        id="manifest-drift",
        title="Manifest and generated binding drift (M0-03/M0-04/M0-17)",
        acceptance="M0-03, M0-04, M0-17, M0-19",
        description=(
            "Seed manifests, Rust/TS/Kotlin/Swift registry bindings, and the "
            "frozen 19-cell profile oracle all match fresh generation."
        ),
    ),
    Gate(
        id="appendix-references",
        title="PRD-1 appendix H/E reference checker",
        acceptance="E-01, E-02, M0-19",
        description=(
            "python3 docs/prd/check_appendices.py docs/prd prints PASS with "
            "appendix H rows and appendix E reference checks."
        ),
    ),
    Gate(
        id="role-code-paths",
        title="role_code_paths filesystem existence (M0-06)",
        acceptance="M0-06, M0-19",
        description=(
            "The inventory checker resolves every exact declared path on the "
            "filesystem, matches glob patterns, and enables the seed freeze."
        ),
    ),
    Gate(
        id="profile-matrix",
        title="19-cell profile build matrix contract, packaging and final execution",
        acceptance="M0-17, M0-20, M0-19, M2-08",
        description=(
            "The contract check validates the frozen 19-cell oracle, M0-20 "
            "pilot registration, OS runner split, M2 profile stage/gate "
            "synchronization, and profile packaging manifest/lifecycle "
            "contract. CI also executes every cell on its assigned runner, "
            "packages each cell, verifies packaging manifests and artifact "
            "inspection, and enforces the M2 gate-strength cells."
        ),
    ),
    Gate(
        id="store-permissions",
        title="Store permission comparison",
        acceptance="M0-17, M0-19",
        description=(
            "Store permission declarations in platform manifests match the "
            "manifest seed expectations for gate-strength cells; deferred "
            "cells are reported without blocking."
        ),
    ),
    Gate(
        id="string-guard",
        title="New string guard (en/ko only, M0-26)",
        acceptance="M0-26, M0-19",
        description=(
            "python3 scripts/string_guard.py fails when a tracked Han string "
            "is new or its occurrence count grows over the frozen baseline."
        ),
    ),
    Gate(
        id="baseline-immutability",
        title="String guard baseline immutability",
        acceptance="M0-26, M0-19",
        description=(
            "python3 scripts/string_guard.py --check-baseline-unchanged REF "
            "requires byte-identical baseline against the PR base commit."
        ),
    ),
    Gate(
        id="manifest-seed-strings",
        title="Manifest seed strings en/ko check",
        acceptance="M0-04, M0-26, M0-19",
        description=(
            "Manifest seed artifacts contain only English/Korean strings; Han "
            "characters and other non-en/ko scripts fail."
        ),
    ),
    Gate(
        id="sbom",
        title="CycloneDX JSON SBOM generation and format validation",
        acceptance="PRD-3 16 M0, M0-19",
        description=(
            "All workspace dependencies produce a validated CycloneDX JSON "
            "artifact; generation or format failure fails CI."
        ),
    ),
    Gate(
        id="ci-budget",
        title="CI budget baseline and recent-5 median 120% rule",
        acceptance="PRD-1 2, M0-19",
        description=(
            "Per-cell duration compared with 120% of the recent-5 median; a "
            "single exceedance warns and two consecutive exceedances fail."
        ),
    ),
    Gate(
        id="identity-single-source",
        title="Identifier single-source checker (M2-05)",
        acceptance="M2-05",
        description=(
            "python3 scripts/ci/check_identity_single_source.py --check --root . "
            "exits 0: base identity schema and derived sites match, and no "
            "unexpected hardcoded base identity literals remain."
        ),
    ),
)

GATE_BY_ID = {gate.id: gate for gate in GATES}
