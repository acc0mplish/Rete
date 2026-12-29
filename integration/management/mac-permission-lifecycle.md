# macOS permission lifecycle (PRD-516, issue 68)

This integration slice hands screen recording and input diagnostics to the existing
temporary registry, then gates viewing and input availability on a fresh confirmed
report. It uses the existing `mac-permission-report.mjs` composer and projection and
the real registry report and SQLite persistence. It never calls OS permission APIs,
opens system settings, changes permissions, or collects real user data.

## Handoff

- `composeMacPermissionStatusReport(body, common, check)` delegates pure boolean
  precheck results to `composeMacPermissionReport` (true becomes `granted`, false
  becomes `unknown`). Explicit diagnostics use the same preflight status vocabulary
  (`granted`, `denied`, `restart-required`, `unknown`) and the same report shape.
- Reports are submitted through `registry.report`, so the existing registry schema
  and validation apply unchanged.

## Transition and restart

- `createMacPermissionTransition({ registry, admin, device })` reads the persisted
  device detail with preflight history.
- A report is accepted only if the registry stores it and the stored preflight
  matches the submitted report.
- `stale-generation`, `duplicate-report`, and `out-of-order-report` submissions are
  rejected without changing state. The previously accepted sequence comes from the
  persisted registry, so rejection survives a process restart and a reopened DB.
- `availability.viewing` requires a fresh report confirmed by the current process
  with `screen: granted`; `availability.input` independently requires
  `input: granted`. A reopened process starts with `awaitingReport: true` and both
  availability flags false until a new report is confirmed.
- `diagnosis` and `changes` come from the existing registry projection, so revoked
  and recovered permissions remain distinguishable after revocation and restoration.

## Evidence boundary

Preflight status is diagnostic evidence only. `actualUse` stays `unverified` for
both viewing and input; availability does not prove a capture or input event
succeeded. Tests use synthetic devices, values, and temporary SQLite files only.
