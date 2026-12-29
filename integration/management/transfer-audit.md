# Synthetic transfer audit

`TransferQueueModel.auditSummaries()` exposes up to 256 immutable, finished approval attempts.
Each payload has exactly `decision`, `approved`, `complete`, `failed`, `cancelled` and
`revoked`. Every tally has `count` and `bytes`. Counts are files, and each approved
file has one terminal outcome per attempt. Approved bytes are selected file sizes.
Complete bytes are fully staged sizes. Failed, cancelled and revoked bytes are the
validated bytes staged before discard. Unstarted files contribute zero bytes.
Retry starts a separate attempt. Denied approvals produce no payload.

`createTransferAuditStore(db, { resolveReceipt })` is a local management entry point.
Pass authenticated contexts separately from the payload. Each context has a role
and a scope containing organization, site, device, generation and current binding
(`organizationId`, `siteId`, `id`, `generation`, `binding`). The trusted receipt lookup
takes an operation ID and returns its expected summary and scope plus
`operationId` and the verified administrator's `actorHash`. An absent or inactive
receipt must resolve to no value. The lookup must use trusted management evidence
independent of the client payload. Keep the ID stable across replay and assign
a separate ID to each new attempt.

The device context may collect. Supply current authorization on every call.
Contexts marked `revoked: true` are denied. Organization readers and administrators
can read the scoped decision and count/byte totals. Only administrators can read
the separate actor ledger for that scope. The summary and ledger insert are atomic. Identical
authorized replay adds no rows. Extra fields, scope mismatches and receipt conflicts
fail before evidence is published. There is no live collector or endpoint.

From the repository root, run the synthetic suites with Node.js 26.

```sh
node --test client/tests/transfer-queue.test.ts client/tests/transfer-stage.test.ts client/tests/transfer-audit.test.ts
node --test integration/management/transfer-audit.test.mjs
```
