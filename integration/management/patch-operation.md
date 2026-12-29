# Local fixture patch journal

PRD-565 uses `createPatchOperation` with caller-owned SQLite in a temporary
directory. The synchronous, trusted adapters provide scope, the current
patch-posture record, a clock, and fixture inventory apply and read.
`lookupScoped` supplies the existing patch-posture inputs, the accepted
software report's positive `reportSequence`, and current fixture
`activity` (`active`, `idle`, or `unknown`). Read policy, installation,
and accepted report together. Keep report sequence stable across restarts
within each installation generation.

`start(principal, input)` takes organization, scope revision, approval
revision, device, product, generation and target version. `retry` adds
`retryOf`, the latest failed or unknown attempt ID for that target.
Every retry rechecks current scope, policy and generation and requires
newer software evidence. `read` takes the scope keys, generation and
`attemptId` and returns historical attempt evidence with current activity.
Attempt status describes the original verification. Use patch posture for
a current compliance comparison.

The journal commits the attempt before calling `applyFixture`. Both fixture
callbacks receive only scoped synthetic identifiers, the generation, the
attempt ID and the approved target version. Apply returns `true` to
acknowledge the fixture update or `false` for a definite failure. A throw
or unacknowledged outcome is unknown. Read returns the synthetic inventory
version. Compliance requires that value and a fresh post-start software
report to match the target under current approval. An installation-scoped
durable watermark rejects regressions in report sequence or observation
time and conflicting reuse of a sequence. The stored target, inventory
readback, starting report, and verification report remain distinct.
A valid terminal report raises sequence and observation time independently
even when approval changes during apply. A mixed pair of maxima cannot
establish a verified report. Invalid or foreign snapshots raise neither
floor. An unapproved version stays unverified. Each
retry must advance both values past the previous attempt, including after
restart. Reading that attempt never consumes additional evidence.

After apply, start and retry enforce the same access checks as read. A caller
who lost access receives only a denial. The terminal record remains available
for an authorized read and a retry with fresh evidence.

Each attempt keeps its own terminal result. If the process stops before
the terminal commit, the prior committed row reads as unknown and blocks
automatic retry for that installation/product. The journal cannot tell
whether the interrupted callback wrote the fixture. Activity is evaluated
from the current scoped record. All results defer reboot, and the journal
provides no reboot interface.

Run from the repository root with Node 26.

```sh
node --test integration/management/patch-operation.test.mjs integration/management/patch-retry.test.mjs
node --test integration/management/patch-posture.test.mjs integration/management/patch-inventory.test.mjs integration/management/software-snapshot.test.mjs integration/management/software-authorization.test.mjs
```
