# Synthetic incident workflow

Use `createIncidentWorkflow` from `registry/incident-workflow.mjs` in a trusted
local composition root. Supply a private SQLite path inside a caller-owned
private directory, a synchronous UTC millisecond clock, a trusted current grant
resolver, a trusted synchronous recovery reader, and an asynchronous synthetic
delivery adapter. Keep SQLite and its journal inside that directory.

Only current admins with the incident's organization and site can open, read,
acknowledge, assign, resolve, or dispatch it. Resolve both assignment references
against current grants. Store the assignee's opaque actor ID. IDs use safe ASCII
and are 1 to 64 characters. Incident IDs are unique within an organization, even
across sites. Use the scoped `read` result for any UI projection.

For devices, convert the numeric query time to ISO UTC before calling the real
tracker's `read`. Return that current DTO. Device dispatch requires matching
identity and available collection. Resolution also requires the tracker to
report resolved, with a recovered indicator and at least two consecutive
healthy reports. The latest report must be fresh and at or after workflow
opening. For other sources return positive recovery evidence matching the
source, organization, and site.

Authorized `read(ref, id)` can include `recovery: { kind, checkedAt }` on
resolved incidents. The resolution transaction stores the final validated
outcome with the state change. The kinds are `device-streak` for device
reports and indicator recovery, `monitor-streak` for the current monitor's
healthy streak, and `confirmed` for an independent positive recovery check.
`checkedAt` is the UTC epoch millisecond of the final check. Resolutions
without a valid stored outcome omit the field, including legacy rows.

Drive `tick(ref)` from the caller. The first eligible tick claims primary
delivery immediately. A reported primary failure permits one primary retry
30 seconds after the first attempt. Fallback is available 60 seconds after
opening while still open, including after confirmed primary delivery. Timing
depends on tick cadence, current access, and collection availability.
Acknowledgement and resolution stop new claims. A send already invoked can finish.

Persist a pending attempt before invoking delivery. Only a fulfilled result of
exactly `true` records delivery. Non-true results and rejections are synthetic
failure signals. Use a bounded adapter with a deadline shorter than 30 seconds.
Closing during a send or observing a pending claim aged 30 seconds records
`unknown`. Unknown attempts are never replayed on the same route. A distinct
fallback can still run. A crash between dispatch and recording its response
leaves the outcome uncertain. Delivery has no exactly-once guarantee.

The adapter receives only the incident ID, source, route, and attempt number.
The fixtures use no recipients, service, or network. Production scheduling,
transport, and process-kill behavior require separate verification. The orphan
fixture seeds a pending row to exercise interrupted-state recovery.

Run from the repository root with Node providing `node:sqlite`.

```sh
node --test integration/management/incident-workflow.test.mjs integration/management/incident-retry.test.mjs
node --test integration/management/incident-recovery-proof.test.mjs
```
