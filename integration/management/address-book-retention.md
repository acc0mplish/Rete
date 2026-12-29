# PRD-459 address-book retention and reassignment

The internal retention service operates on the same trusted snapshot as
`projectAddressBook`. Its synchronous transaction adapter loads current
device rows, current team membership, delegation rows and revocations.
The adapter commits row changes, revocations and audit events together.
The SQLite proof stores a single synthetic snapshot and its audit ledger.
The existing team-book guard in the proof reads the same active row and
assignment version through its existing callbacks.

Delete removes the row from active views immediately. The trash deadline is
the earlier of the configured recovery window and the original retention
deadline. Both boundaries are exclusive. A scoped administrator can purge
expired rows. Purge removes retained row content and keeps revocation IDs.
Audit events contain hashed actors, site transitions and epochs. They are
visible only to current administrators with access to both sites.

The adapter must provide a synchronous `retainUntilFor` lookup keyed by
organization, relay, code, binding and generation. It reads the original
deadline independently of the mutable device row in the same transaction.
Keep that policy available through purge. The trusted ordered audit ledger
stores internal lifecycle and deletion hashes omitted from visible history.
The latest deletion must match the target, edit version and all three times.
Timestamps are nonnegative safe integers. Recovery must end exactly at
`min(deletedAt + retentionMs, retainUntil)` and strictly after deletion.
Active rows cannot carry trash timestamps. Invalid rows are hidden and
cannot be changed or purged. Legacy trash lacking deletion evidence or
rows inconsistent with a changed policy require trusted reconciliation.

Restore and move require the current administrator scope revision, the
exact target and edit revision, and access to the source site. A move also
requires access to the destination site. These operations clear the old team
association, advance the target scope epoch, and replace the edit revision.
Restore preserves the original retention deadline. Delete, restore, move and
purge retire matching delegations for the organization, relay and code.
A matching code on another relay has separate grants and lifecycle.
Stale and denied commands leave the snapshot and audit ledger unchanged.

The transaction adapter must supply current identity, a nondecreasing
authority clock, and revocation and epoch state that cannot be rolled back
with restored rows. The SQLite proof covers reopening committed state. Full
backup rollback, production persistence, automatic purge scheduling, and
operational rollout require separate integration.

Synthetic proof in `address-book-retention.test.mjs` and
`address-book-move.test.mjs` covers expiry boundaries, scoped purge, revoked
grant replay, competing writers, stale revisions, rollback on audit failure,
malformed deadlines, and reopening after deletion, restore and move,
including a missing recovery deadline after expiry.
