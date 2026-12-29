# Local synthetic support assignment

`createSupportAssignment` combines the #93 queue and #82 proof modules on one
registry SQLite connection. Use a dedicated synthetic registry. The clock and
proof tables use a fixed organization epoch in this assembly. Installation
generations are independently checked through the enrollment binding and
included in each claim's stored scope.

The caller supplies a synchronous trusted `verifyContext(principal)` as in the
queue. Host and user contexts carry their own actor, organization, role,
revision, site, and binding. `resolveTarget({ organizationId, binding, site,
deviceId, generation })` resolves the live host and user identities, permitted
operations, expiry in epoch milliseconds, and optional transport. These are
trusted resolver functions with no writes or reentrant calls. Host and user
must have distinct issuer/subject pairs. Use the assembly for queue mutations
on managed bindings and keep the raw queue and proof interfaces internal.

1. Use `mutate` for open, claim, controller acknowledgment and host
   acknowledgment. Keep the returned `assignmentId` with the claim. The claim
   and its scope record commit together. A claim without both acknowledgments
   cannot request or consume a proof.
2. Request consent with the current operator and decide with the independently
   resolved user. The internal #82 consent decision is addressed to its host
   scope only after the user gate passes. Consumption rechecks installation,
   queue receipts, operator membership, pinned host/user identities, and
   action parameters inside the proof transaction. A consumed proof is a
   synthetic result with no execution capability.
3. Revoke or offboard through `mutate`. The queue change immediately closes
   all consent paths for affected claims. Old proof records remain as
   evidence. The original host calls `receiveStop` with the claim ID, then
   `confirmStop` with the exact reply and current revoked queue revision.
   Confirmation checks the stopped input and transfer state before clearing
   the claim and applying the queue's host-stop transition in one queue
   transaction. The same exact reply can be retried if proof termination
   commits and the queue transaction fails. A new claim uses a different
   proof scope and requires new acknowledgments and user approval.

Site moves and enrollment replacement invalidate old claims immediately.
Managed pending claims block another claim for that device until exact host
stop, including across enrollment generations. Retired cleanup requires the
original host's trusted binding context. Legacy #93 claims have no pinned
identities or linked #82 stop evidence and cannot authorize through this
assembly. Standalone synthetic stores should keep their existing test scope.

Use `listReviewed` and `mutateReviewed` as the SupportQueue callbacks. Review
mutations return the updated timeline within the same SQLite transaction as the
queue write. Dispatchers see consent events on verified bindings in their
current site scope, including retired bindings. Operators see consent events
only for their own current claim on an active binding. A move never copies
events into the destination binding. Offboarding removes operator access.

Each recorded consent write is captured in the proof transaction. A denied
request replay that performs no SQLite write adds no event. Queue receipts and
consent writes are ordered by UTC timestamp, then by queue revision and
persistent consent sequence. Only event kind and timestamp leave the store.
Legacy proof rows cannot establish the sequence of past decisions and have
no inferred timeline entries.

The integration tests use temporary on-disk SQLite registry fixtures and
synthetic principals. They cover writer contention, stale claim revisions,
consent separation, one-time consumption, wrong stop IDs and receipts,
reopen, site moves, and offboarding. Run from the repository root:

```sh
node --test integration/management/support-assignment.test.mjs \
  integration/management/support-assignment-restart.test.mjs \
  integration/management/support-assignment-timeline.test.mjs \
  integration/management/support-assignment-timeline-restart.test.mjs
```
