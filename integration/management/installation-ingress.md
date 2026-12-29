# Installation lifecycle report admission

PRD-540 (#58) checks the installation lifecycle journal at the registry binding
gate for `deviceAudit`, `reportReadiness`, `reportLease`, and `report`. It runs
after existing device certificate and binding checks. Report, audit, and lease
writes use their existing `BEGIN IMMEDIATE` transaction. Readiness uses its
existing read transaction. The journal lookup uses the same connection and
transaction as the operation, including when an operator initializes or updates
the journal on another connection after registry startup.

The gate resolves the active installation and assignment witness against the
latest approved enrollment sequence using the lifecycle's existing lookup.
It replays all matching revisions using the existing verifier. The query can
also find rows with damaged stream keys through the assignment binding or
enrollment sequence. A verified `installed` state permits normal processing.
Every other lifecycle state, an invalid history, or an unreadable journal returns
`403 forbidden`. Valid legacy databases without a journal and devices without
applicable events continue through their existing binding checks.

Physical confirmation can restore an eligible generation after a physical-check
request. An approved re-enrollment starts a fresh generation, with report watches
and lease attempts still bound to the original generation and assignment.
Admission writes no journal or queue state. It retains historical records and
management reads. The existing journal writer remains the operator authority.

Replay verifies the history present in SQLite. Its integrity depends on the
existing append-only controls. Removing the entire journal or a valid suffix by
bypassing those controls can make the resulting database indistinguishable from
an earlier valid one.

## Local verification

From the repository root with Node.js 26:

```sh
node --test integration/management/installation-ingress.test.mjs integration/management/installation-ingress-restart.test.mjs
node --test integration/management/installation-lifecycle.test.mjs integration/management/installation-lifecycle-restart.test.mjs integration/management/installation-retirement.test.mjs integration/management/watch-generation-turnover.test.mjs integration/management/readiness.test.mjs integration/management/report-lease.test.mjs
```

The new tests use synthetic temporary SQLite files with a separate operator
connection. They exercise the registry directly, including competing claims
from separate worker connections, pause and confirmation across reopen, damaged
proof, unrelated devices, and stale lease requests after re-enrollment.
Separate-process and loopback mTLS verification from the PRD remains pending.
