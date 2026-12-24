# M0-19 Permanent CI Gate Bundle

This document is the CI contract for the permanent PR gate bundle introduced by M0-19.
The canonical machine-readable gate denominator lives in `scripts/ci/gates.py`; the
runner is `scripts/ci/run_gates.py`, and the workflow is `.github/workflows/ci.yml`.

## Closure evidence rule

`docs/prd/check_prd_consistency_v5.py` FAIL 0 / WARN 0 is a gate, not closure evidence.
v5 체커의 FAIL 0은 닫힘 근거가 아니다. Passing the v5 checker only proves the
mechanically decidable consistency checks; it does not close PRD blockers or replace
adversarial review. M0-19 ownership of this gate does not change that rule.

## Gate denominator (13 gates)

Each gate in this table is registered in `scripts/ci/gates.py` and reproduced by the
intentional-violation tests in `scripts/ci/test_ci_gates.py`.

| Gate id | Command | Expected | Acceptance |
|---|---|---|---|
| `v5-consistency` | `python3 docs/prd/check_prd_consistency_v5.py docs/prd` | `FAIL 0 / WARN 0`, rc 0 | PRD-1 2/5, M0-19 |
| `inventory-generator` | `python3 docs/prd/gen_inventory.py --check` | rc 0, `OK 미매핑 0건` | M0-05, M0-19 |
| `completeness` | `python3 docs/prd/gen_inventory.py --check` | frozen denominators, unmapped 0, duplicate 0, manifest diff 0 | M0-05, M0-19 |
| `manifest-drift` | `generate_seed_manifests.py --check`, `generate_registry_bindings.py --check`, `generate_profile_matrix.py --check` | drift 0 | M0-03, M0-04, M0-17, M0-19 |
| `appendix-references` | `python3 docs/prd/check_appendices.py docs/prd` | `PASS: appendix H rows=...`, `appendix E refs=...`, `fails=0` | E-01, E-02, M0-19 |
| `role-code-paths` | `python3 docs/prd/gen_inventory.py --check` | `M0-06 role_code_paths:`, seed freeze PASS | M0-06, M0-19 |
| `profile-matrix` | `python3 scripts/ci/run_profile_matrix.py --validate-contract --root .` plus matrix jobs | contract OK; final 19-cell harness run enforces gate cells | M0-17, M0-20, M0-19 |
| `store-permissions` | `python3 scripts/ci/check_store_permissions.py --root .` | gate cells match; deferred mismatches warn | M0-17, M0-19 |
| `string-guard` | `python3 scripts/string_guard.py` | no new or increased Han strings | M0-26, M0-19 |
| `baseline-immutability` | `python3 scripts/string_guard.py --check-baseline-unchanged <REF>` | baseline bytes identical to `<REF>` | M0-26, M0-19 |
| `manifest-seed-strings` | `python3 scripts/ci/check_manifest_strings.py --root .` | manifest seed strings en/ko only | M0-04, M0-26, M0-19 |
| `sbom` | `python3 scripts/ci/generate_sbom.py --root . --out <artifact>` | validated CycloneDX JSON artifact | PRD-3 16 M0, M0-19 |
| `ci-budget` | `python3 scripts/ci/ci_budget.py check --baseline ... --history ...` | OK/WARN rc 0; consecutive overruns rc 1 | PRD-1 2, M0-19 |

`scripts/ci/run_gates.py --list` prints the same denominator, and
`scripts/ci/run_gates.py --out-dir ci-artifacts/gates` writes `gate-report.json` plus one
log per gate. CI uploads `ci-artifacts/gates` so the appendix H/E inspection output
(`appendix-references.log`) remains as CI evidence.

## Intentional violation reproduction

`python3 scripts/ci/test_ci_gates.py` builds a temporary git repository fixture, runs every
gate on a clean base, and then proves every gate in the denominator fails after a committed
intentional violation:

* v5: garbled duplicate sentence (`check 54`) in PRD-3.
* inventory-generator: edit `docs/prd/INVENTORY.md` without regenerating.
* completeness: add an unowned Tauri command to `generate_handler!`.
* manifest-drift: edit a generated registry binding.
* appendix-references: append a dangling appendix E reference to PRD-1.
* role-code-paths: change a declared manifest path to a nonexistent file.
* profile-matrix: tamper with the M0-20 pilot target feature list.
* store-permissions: remove a required store permission key from `Info.plist`.
* string-guard: commit a new tracked Han string.
* baseline-immutability: modify the baseline in a new commit.
* manifest-seed-strings: add a Han string to the manifest seed JSON.
* sbom: corrupt `Cargo.lock`.
* ci-budget: append two consecutive over-budget runs to budget history.

## String guard and baseline immutability

* `python3 scripts/string_guard.py` scans tracked UTF-8 lines for Han characters
  (U+3400-U+4DBF and U+4E00-U+9FFF). New or increased Han strings fail; only golden and
  fixture path segments are excludable, never docs or comments.
* Baseline immutability: `python3 scripts/string_guard.py --check-baseline-unchanged REF`
  compares `scripts/string_guard_baseline.tsv` byte-for-byte with `REF:scripts/string_guard_baseline.tsv`.
  The initial PR uses a commit containing the baseline as PR evidence; after baseline
  introduction, PRs and M0-19 CI use the PR base commit. Regenerating the baseline in a
  PR is forbidden (`--write-baseline` is not run in CI).
* Manifest seed strings: `scripts/ci/check_manifest_strings.py` decodes the manifest seed
  JSON, profile oracle, pilot targets, and generated Rust seed table. Only ASCII and Hangul
  are allowed (en source + ko); Han and other non-en/ko scripts fail. This handoff from
  M0-26/M0-04 is registered in the M0-19 CI gate list and executed on every PR.

## 19-cell profile build matrix and OS runner split

The frozen split lives in `scripts/ci/runner_split.json` and is emitted as a GitHub
Actions matrix by `scripts/ci/run_profile_matrix.py --github-matrix`. Every one of the 19
cells runs on its assigned runner; local single-machine execution is not assumed.

| Cell group | Cells | Assigned runner |
|---|---|---|
| Windows | `full-windows`, `controller-windows`, `agent-windows`, `test-no-terminal-windows`, `test-no-mic-windows` | `windows-latest` |
| macOS | `full-macos`, `controller-macos`, `agent-macos`, `test-no-terminal-macos`, `test-no-mic-macos` | `macos-latest` |
| Linux | `full-linux`, `controller-linux`, `agent-linux`, `test-no-terminal-linux`, `test-no-mic-linux` | `ubuntu-latest` |
| Android | `controller-android` (binding compile + seed calculation) | `ubuntu-latest` |
| iOS | `controller-ios` (binding compile + seed calculation) | `macos-latest` |
| Web | `web-console-web-server` (Web + Server seed calculation) | `ubuntu-latest` |
| Server | `relay-server` (seed calculation) | `ubuntu-latest` |

Each cell job runs `scripts/ci/run_matrix_cell.py`, which builds the real profile artifacts
(Vite profile build, Rust profile build with the frozen features, compiled profile seed
binary, mobile binding compile where required), writes `bundle.json`, and records
`timing.json`. `matrix-gate` downloads all cell artifacts and runs
`python3 scripts/ci/run_profile_matrix.py --final --artifacts-root ... --enforce-gate`,
which calls the M0-17 harness across all 19 cells. Gate-strength cells (the six
`test-no-terminal` / `test-no-mic` desktop cells) block; deferred cells (13) are recorded
and do not block, matching M0-17. Store permission comparison is part of the harness and
also available as the standalone `store-permissions` gate.

Seed freeze rule: provisional matrix results recorded before seed freeze are never gate
evidence. Only reruns after the seed freeze (M0-06 pass) count as final M0-21 evidence.
The checked-in `crates/airhand-module/reports/m0-17-provisional-matrix.json` remains marked
`provisional_not_gate_evidence`.

## SBOM

`python3 scripts/ci/generate_sbom.py` reads every Cargo lockfile in the repository (root
workspace plus independent client/web/mobile workspaces) and the client npm lockfile, and
writes a CycloneDX JSON 1.5 document with one `library` component per resolved package,
deduplicated by purl. Format validation checks `bomFormat`, `specVersion`, metadata
component/timestamp, component fields, unique `bom-ref`, purl syntax, namespaced
properties, and SHA-256 lengths. Generation or validation failure exits non-zero and fails
the `sbom` gate/job. CI uploads the SBOM as the `sbom-cyclonedx` artifact.

## CI duration budget

* Baseline: `docs/ci/budget-baseline.json` records one measured baseline per cell and its
  assigned runner (rollout calibration; adjust at introduction with
  `python3 scripts/ci/ci_budget.py record ...`).
* Rule: each run is compared with 120% of the recent-5 median of runs after the baseline.
  Fewer than five prior runs (rollout window) use the recorded baseline as the reference.
* Single exceedance: `WARN`, exit code 0. Two or more consecutive exceedances: `FAIL`, exit
  code 1. A passing run resets the streak. Shared-runner variance therefore does not fail
  CI on one slow run.
* `docs/ci/budget-history.json` holds the baseline anchor run and initial history. CI
  collects per-cell `timing.json` artifacts, fetches prior completed `ci.yml` runs through
  the GitHub Actions API when available, and evaluates the budget in the `budget` job.
  `scripts/ci/test_ci_gates.py` verifies OK, single-warning, consecutive-failure, and
  recent-median adaptation behavior.

## General PR CI

`.github/workflows/ci.yml` also runs workspace Rust tests (`cargo test --workspace`,
`cargo test -p airhand-link --no-default-features`), client tests (`npm test`), the Python
gate/test suites, the 19-cell profile matrix, SBOM, and budget evaluation on every pull
request and push to main.

## Local reproduction

```bash
python3 scripts/ci/run_gates.py --baseline-ref main --out-dir ci-artifacts/gates
python3 scripts/ci/test_ci_gates.py
python3 scripts/ci/generate_sbom.py --out ci-artifacts/sbom.cyclonedx.json
python3 scripts/ci/ci_budget.py check \
  --baseline docs/ci/budget-baseline.json --history docs/ci/budget-history.json
python3 scripts/ci/run_profile_matrix.py --validate-contract --root .
```
