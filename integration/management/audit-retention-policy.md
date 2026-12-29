# PRD-560 local audit retention

Use `createAuditRetentionPolicy(ledger, collector, options)` with independent
SQLite connections, an initialized collector and a witnessed audit tip.
The local host provisions a stable private 32-byte `journalKey` across restarts.
The trusted synchronous `resolveAuthority(principal, scope)` must resolve the
presented principal to the current live login, actor and grant for that exact
organization, device and generation. Return the matching scope fields with
`actor`, `login`, `canSweep: true`, `revision`, `permissionRevision` and positive
integer `days`. Return null if authority is unavailable. Revisions must change
on policy or grant changes, including rollback to a prior value. Login
identifiers must be unique per session. The resolver supplies the retention
duration. Request fields supply the scope only.

`review(principal, scope)` returns an opaque approval token. Invoke
`sweep(principal, scope, token)` to consume it. Use the same live identity and
scope with `outcome(principal, scope, token)` to read a confirmed result or null.
Successful results contain only `status` and the number of rows deleted by that
approval. Replaying a confirmed approval returns its stored count. Current
authority is required for consumption, recovery and outcome lookup.

The sweep witnesses the approved deletion boundary in the independent ledger
before committing the collector. It removes the contiguous expired, witnessed
prefix using the existing audit retention primitive. Receipt time is inclusive
at the cutoff. Unknown receipt times stop the prefix. Confirmation verifies the
collector anchor, remaining chain and retained receipt evidence. A restart can
confirm an already committed deletion or retry a rolled-back deletion against
the same sealed snapshot and cutoff. Changed authority, a changed deletion
boundary or a changed retained receipt fails closed. An unresolved sweep can
block later sweeps for the same scope. Recovery uses the original token.

The journal authenticates approvals, intent and outcomes with the local key.
It stores scoped digests, audit boundaries and counts without audit bodies,
raw actor or login identifiers, or raw policy revisions. Keep the independent
ledger and key protected. Whole-ledger rollback or loss needs a separate
trusted recovery procedure. Existing low-level audit primitives remain for
trusted callers. This facade is a local entry point with no HTTP, scheduler,
production authority provider, or physical SQLite byte-erasure claim.

Run from the repository root with Node 26.

```sh
node --test integration/management/audit-retention-policy.test.mjs integration/management/audit-retention-restart.test.mjs integration/management/audit-lifecycle.test.mjs integration/management/registry/device-audit-retention.test.mjs
```

A committed zero-row intent can finish after checkpoint advancement. Retry with
the original authorized token. Confirmation verifies the original head, anchor
and receipt prefix against the current chain and checks the latest checkpoint
evidence. It records the original zero result without evaluating newer rows
for deletion. A subsequent review can sweep the current checkpoint.
