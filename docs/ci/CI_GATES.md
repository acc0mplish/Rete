# M0-19 Permanent CI Gate Bundle

This document is the CI contract for the permanent PR gate bundle introduced by M0-19.
The canonical machine-readable gate denominator lives in `scripts/ci/gates.py`; the
runner is `scripts/ci/run_gates.py`, and the workflow is `.github/workflows/ci.yml`.

## Closure evidence rule

`docs/prd/check_prd_consistency_v5.py` FAIL 0 / WARN 0 is a gate, not closure evidence.
v5 체커의 FAIL 0은 닫힘 근거가 아니다. Passing the v5 checker only proves the
mechanically decidable consistency checks; it does not close PRD blockers or replace
adversarial review. M0-19 ownership of this gate does not change that rule.

## Gate denominator (14 gates)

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
| `profile-matrix` | `python3 scripts/ci/run_profile_matrix.py --validate-contract --root .` and `python3 scripts/ci/profile_packaging.py --validate-contract --root .` plus matrix jobs | contract OK; packaging manifests and lifecycle verified; final 19-cell harness run enforces the M2 gate cells | M0-17, M0-20, M0-19, M2-08 |
| `store-permissions` | `python3 scripts/ci/check_store_permissions.py --root .` | gate cells match; deferred mismatches warn | M0-17, M0-19 |
| `string-guard` | `python3 scripts/string_guard.py` | no new or increased Han strings | M0-26, M0-19 |
| `baseline-immutability` | `python3 scripts/string_guard.py --check-baseline-unchanged <REF>` | baseline bytes identical to `<REF>` | M0-26, M0-19 |
| `manifest-seed-strings` | `python3 scripts/ci/check_manifest_strings.py --root .` (plus `python3 scripts/string_guard.py`) | manifest seed strings en/ko only | M0-04, M0-26, M0-19 |
| `sbom` | `python3 scripts/ci/generate_sbom.py --root . --out <artifact>` | validated CycloneDX JSON artifact | PRD-3 16 M0, M0-19 |
| `ci-budget` | `python3 scripts/ci/ci_budget.py check --baseline ... --history ...` | measured: OK/WARN rc 0, FAIL rc 1; unmeasured baseline: PENDING rc 3 (not PASS) | PRD-1 2, M0-19 |
| `identity-single-source` | `python3 scripts/ci/check_identity_single_source.py --check --root .` | rc 0, `OK: identifier single-source preflight passed`, 0 unexpected hardcoded base identity literals | M2-05 |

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
* ci-budget: use a measured baseline and append two consecutive over-budget runs to budget history.
* identity-single-source: add a tracked file containing a hardcoded duplicate base identity literal.

## Identifier single-source gate (M2-05)

`identity-single-source` is a blocking gate that runs
`python3 scripts/ci/check_identity_single_source.py --check --root .`. The checker
treats `client/build-identity.json` as the single base identity source and fails on
structural or schema drift in the static Tauri fallback, `white_label.rs` `BASE_*`
constants, mobile resolver and web branding derivations, iOS App Group / URL scheme /
fallback values, Android namespace / debug suffix / archive / update template,
release update manifest / staging / artifact names, and on unexpected hardcoded base
identity literals. Wire-frozen and persisted compatibility strings, historical
documentation, test fixtures, generated/package paths, validated legacy sites, and
explicitly documented legacy duplicates are allowlisted with reasons in the checker;
new literals fail `--check` until they are derived or explicitly classified.
`python3 scripts/ci/test_identity_single_source.py` covers the checker and runs in
the CI Python tests job; the gate itself runs through `run_gates.py` in the gates job.

## String guard and baseline immutability

* `python3 scripts/string_guard.py` scans tracked UTF-8 lines for Han characters
  (U+3400-U+4DBF and U+4E00-U+9FFF). New or increased Han strings fail; only golden and
  fixture path segments are excludable, never docs or comments.
* Baseline immutability: `python3 scripts/string_guard.py --check-baseline-unchanged REF`
  compares `scripts/string_guard_baseline.tsv` byte-for-byte with `REF:scripts/string_guard_baseline.tsv`.
  After baseline introduction, PRs and M0-19 CI use the PR base commit. The initial
  baseline-introduction PR exception applies only when the PR base predates the baseline
  file: the workflow then compares against the commit that introduced the baseline in the
  branch (detected via `git log -- scripts/string_guard_baseline.tsv`, or supplied through
  the `workflow_dispatch` input `baseline_ref`). The exception does not apply to later PRs.
  Regenerating the baseline in a PR is forbidden (`--write-baseline` is not run in CI).
* Manifest seed strings: `scripts/ci/check_manifest_strings.py` decodes the manifest seed
  JSON, profile oracle, pilot targets, and generated Rust seed table. Only ASCII and Hangul
  are allowed (en source + ko); Han and other non-en/ko scripts fail. The M0-19 issue text
  names `python3 scripts/string_guard.py` for the manifest seed en/ko handoff; CI runs both
  the repo-wide `python3 scripts/string_guard.py` guard and the dedicated seed-field
  `scripts/ci/check_manifest_strings.py` gate, and both are registered in the M0-19 CI
  gate list and executed on every PR.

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
binary, mobile binding compile where required) and records `timing.json` and `result.json`.
Build cells (15) also write `seed.json`, `frontend-bundle.json`, and `bundle.json`;
seed-calculation cells (4: `controller-android`, `controller-ios`, `relay-server`,
`web-console-web-server`) write `seed.json` and `result.json` without a `bundle.json`
(`controller-android` / `controller-ios` include `binding_compile_status` in `result.json`).
The Vite profile build filters lazy route boundaries to the frozen M0-17 profile seed and
applies M0-20 test-build exclusions; the artifact collector preserves all emitted frontend
artifacts, emits ownership artifacts for every compiled source path matched to manifest
`role_code_paths`, and fails on a missing or 0-byte binary instead of fabricating positive
bytes. `console.web` is a Web-only Local module (`platforms.local = ["Web"]`); desktop
builds (`TAURI_ENV_PLATFORM` set, with `import.meta.env.RETE_DESKTOP` folded to true)
resolve `client/src/lib/backend/web.ts` and `client/src/components/WebUnsupported.tsx` to
virtual stubs, so those `console.web`-owned files never enter the desktop chunk graph or
collector ownership artifacts. Web console builds leave `TAURI_ENV_PLATFORM` unset and
keep the real web backend and unsupported-browser UI. The guard is covered by the client
`module-chunks` test. `matrix-gate` depends on `gates` (including `role-code-paths` seed freeze), downloads
all cell artifacts, and runs
`python3 scripts/ci/run_profile_matrix.py --final --artifacts-root ... --enforce-gate`.
It passes `--seed-freeze-verified` only when the `gates` job passed; otherwise the final
report is emitted as `provisional_not_gate_evidence`, never gate evidence. The M2 gate-strength
cells (12: the six `test-no-terminal` / `test-no-mic` desktop cells plus the three
controller-desktop and three agent-desktop cells) block; deferred cells (7: the three full
desktop cells and four seed-calculation cells) are recorded and do not block. Store
permission comparison is part of the harness and also available as the standalone
`store-permissions` gate.

Profile packaging (M2-08): every matrix cell runs
`python3 scripts/ci/profile_packaging.py --root . --cell <cell> ...` and writes
`packaging-manifest.json` (profile, platform, independent-oracle seed units, identifier
source hash, included assets/services/icons/permissions, lifecycle actions, and
signing/notarization status). Build cells stage the real compiled binary, frontend dist,
platform files, icons, and declared platform resources under a profile/cell-scoped
`packages/<profile>/<cell-id>/` layout; seed-calculation cells write a seed-only manifest
explicitly marked with no native build. `matrix-gate` runs
`profile_packaging.py --verify-artifacts --cells-root ci-artifacts/cells`, which validates
every manifest, re-runs independent-oracle inclusion, positive inclusion, cross-cell diff
oracle, zero excluded artifacts, store permissions, and the install/uninstall/profile-switch
residual asset/service simulation. Native installers, code signing, and macOS notarization
remain platform release-build evidence (M2-10 handoff); manifests record that boundary
without claiming produced signing evidence.

Seed freeze rule: provisional matrix results recorded before seed freeze are never gate
evidence. Only reruns after the seed freeze (M0-06 pass) count as final M0-21 evidence.
The checked-in `crates/rete-module/reports/m0-17-provisional-matrix.json` remains marked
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

* Baseline status: `docs/ci/budget-baseline.json` is fully calibrated from the first
  live GitHub Actions run (`51752849711`, 2026-12-25): all 19 cells are `status: measured`
  with `source: first_live_ci`, positive `baseline_seconds`, and a `measured_at` timestamp.
  `measurement_status` is `measured` and each cell records its assigned runner.
* First-live-CI calibration: the 19 `timing.json` artifacts from that run were collected and
  applied with `python3 scripts/ci/ci_budget.py calibrate --baseline docs/ci/budget-baseline.json
  --timings <collected-run.json> --source first_live_ci`. Earlier local-host measurements
  were superseded; cells are now compared on their assigned GitHub Actions runners.
* Previous local-host measurements (2026-12-24, source tree
  `f76e99750ae3637121c60f6f2db9c6311dd5505e`) remain in
  `docs/ci/budget-history.json` as the local run (`local-macos-arm64-2026-12-24-r1`,
  provenance `scope: local_host_not_ci`). They are historical local context, not runner
  baselines; CI replaces the local history with GitHub Actions timing artifacts fetched
  through the GitHub Actions API.
* `ci-budget` gate behavior: with all 19 cells measured, the gate reports `PASS`/`WARN`/`FAIL`
  from the budget rule and `BUDGET OK`/`BUDGET WARN`/`BUDGET FAIL`. A pending baseline is
  still reported as `BUDGET PENDING` (rc 3) when any cell is `pending_measurement`; CI treats
  that pending state as a warning, never as a PASS claim.
* Rule (for measured cells): each run is compared with 120% of the recent-5 median of runs
  after the baseline. Fewer than five prior runs (rollout window) use the recorded measured
  baseline as the reference.
* Single exceedance: `WARN`, exit code 0. Two or more consecutive exceedances: `FAIL`, exit
  code 1. A passing run resets the streak. Shared-runner variance therefore does not fail
  CI on one slow run.
* `docs/ci/budget-history.json` holds the local-host run
  (`local-macos-arm64-2026-12-24-r1`, provenance `scope: local_host_not_ci`) as historical
  context. CI collects per-cell `timing.json` artifacts, fetches prior completed
  `ci.yml` runs through the GitHub Actions API when available (which replaces the local run
  in the CI copy), and evaluates the budget in the `budget` job.
* History sampling rule: `fetch-github-history` samples a historical
  `profile-matrix <cell>` job only when the job is `completed` with
  `conclusion: success`, its matrix cell step succeeded (when step data is present),
  and both `started_at` and `completed_at` produce a positive duration. Canceled jobs
  and jobs that fail early (for example dependency installation or lockfile errors
  before the cell builds) are excluded because their short wall-clock durations are
  not completed cell measurements; batch jobs (`profile-matrix macOS batch`) have no
  per-cell job duration. Deferred cells run with job-level `continue-on-error: true`;
  the GitHub Actions jobs API has reported `conclusion: failure` for a deferred cell
  whose `Run matrix cell` step failed, which the conclusion filter already excludes,
  and as a conservative guard a payload that reports job `conclusion: success` is
  still excluded when its `steps` list lacks a completed, successful `Run matrix cell`
  step (failed or skipped early cells). A job entry with an unparseable or non-string
  start/complete timestamp is skipped with a warning naming the job rather than
  aborting the whole history fetch. A run with no successful cell job is omitted, and
  no duration is fabricated or substituted. The current run's cell timings are still
  collected from `timing.json` artifacts and appended to history even when the overall
  workflow run fails for an unrelated gate or budget result. The 120% recent-5 median,
  consecutive-2 failure, and measured-baseline rollout policy are unchanged by these
  sampling filters.
* `scripts/ci/test_ci_gates.py` verifies pending behavior, calibrated baselines, OK,
  single-warning, consecutive-failure, calibration, provenance recording, recent-median
  adaptation behavior, history sampling that filters canceled or early-failed matrix
  jobs so their short durations cannot skew the recent-5 median, warning-and-skip
  handling for malformed job timestamps, and exclusion of deferred jobs reported as
  successful when their `Run matrix cell` step failed or was skipped.

## General PR CI

`.github/workflows/ci.yml` also runs workspace Rust tests (`cargo test --workspace`,
`cargo test -p rete-link --no-default-features`), independent workspace tests for
`client/src-tauri` (`cargo test --manifest-path client/src-tauri/Cargo.toml --lib --locked`)
and `web` (`cargo test --manifest-path web/Cargo.toml --locked`), client tests (`npm test`;
the two Caps Lock tests force a non-Mac platform before importing the module so they are
host-independent), the Python gate/test suites, the 19-cell profile matrix, SBOM, and
budget evaluation on every pull request and push to main. The Android and iOS native
workspaces contain no unit tests; they are compiled by the `controller-android` and
`controller-ios` matrix binding-compile cells.

### M0-21 gate report validation

The `python-tests` job also runs the M0-21 gate report validator and its tests on every
pull request and push to main:

* `python3 scripts/ci/m0_gate_report.py --check` validates
  `docs/prd/M0-gate-report.md` against the section 4 checklist, evidence paths and commit
  references, the Appendix D 12-row golden table, the unresolved M0-18 and M0-19 blocker
  artifacts, and rejects positive M0 completion or gate-pass claims outside negative
  context. The job checks out full git history (`fetch-depth: 0`) so historical commit
  references in the report can be verified.
* `python3 scripts/ci/test_m0_gate_report.py` covers the validator contract and claim
  bypass variants.

This validation is part of the Python test job, not an additional gate in the 14-gate
`scripts/ci/gates.py` denominator. Passing it validates the evidence package only; it
does not close M0-21 or change the unresolved blocker status.

## Local reproduction

```bash
(cd client && npm ci --no-audit --no-fund && node scripts/build-riv-web.mjs)
python3 scripts/ci/run_gates.py --baseline-ref main --out-dir ci-artifacts/gates
python3 scripts/ci/test_ci_gates.py
python3 scripts/ci/test_identity_single_source.py
python3 scripts/ci/check_identity_single_source.py --check --root .
python3 scripts/ci/m0_gate_report.py --check
python3 scripts/ci/test_m0_gate_report.py
python3 scripts/ci/generate_sbom.py --out ci-artifacts/sbom.cyclonedx.json
python3 scripts/ci/ci_budget.py check \
  --baseline docs/ci/budget-baseline.json --history docs/ci/budget-history.json
python3 scripts/ci/run_profile_matrix.py --validate-contract --root .
# Local host cell run: omit --runner-label (it is only for assigned CI runner
# checks) and record local provenance separately in budget baseline/history.
python3 scripts/ci/run_matrix_cell.py --root . --cell full-macos \
  --out-dir ci-artifacts/cells/full-macos
python3 scripts/ci/run_profile_matrix.py --final \
  --artifacts-root ci-artifacts/cells --out ci-artifacts/local-m0-17-matrix.json
```

`run_matrix_cell.py` clears any inherited `CARGO_TARGET_DIR` so a developer-global
target directory cannot redirect the build away from the workspace-local `target/`
directory that the binary and dep-info checks inspect. Local host runs must not be
presented as assignments to `windows-latest`, `macos-latest`, or `ubuntu-latest`; the
recorded `result.json`/`timing.json` remain local artifacts and any baseline/history
entry needs `provenance.scope=local_host_not_ci`.
