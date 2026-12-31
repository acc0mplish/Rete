# Windows reporter coordination (PRD-434)

## Included in this change

The opt-in module runs the existing watch-once claim, start, and report callbacks
under a Windows installation owner. It uses the same lease format and report
body as watch-once. The server remains authoritative for report acceptance,
sequence checks, lease expiry, and deduplication. The report callback must
resolve only after acceptance, as `sendReport` does.

The installer or lifecycle controller supplies a stable installation UUID and
an approved binding consisting of organization ID, registration ID, generation,
and installation scope. A system installation selects its service. A user
installation selects its eligible tray instance. The controller supplies
eligibility from its own approved registration and Windows lifecycle state.
Use a fresh random instance UUID on startup or login. Pass `null` as the
candidate to clear ownership on logoff or shutdown. Both reporters must use the
same database path and installation UUID for the same installation.

Use an absolute path in an installation-private directory on a local disk.
The installer must provision Windows ACLs for the directory, database, and
sidecars before use. Treat database write access as authority to change owner.
Each process opens its own connection. Use the revision from the controller's
last observed state for changes. On a CAS conflict, reread authoritative
registration and lifecycle state before retrying.

```js
import { openWindowsReporterState, runWindowsReporter } from './windows-reporter.mjs';

const ownership = openWindowsReporterState(databasePath);
try {
  // expectedRevision is null for a new installation. Obtain the current revision
  // with ownership.revision(binding.installation) during lifecycle reconciliation.
  const revision = ownership.setOwner(binding, expectedRevision, candidate);
  if (revision !== null) {
    const outcome = await runWindowsReporter({
      ownership, binding, revision, candidate, url, tls, body, signal,
      lease, send, persistSequence,
    });
    handleOutcome(outcome);
  }
} finally {
  ownership.close();
}
```

`lease(url, tls, request, signal)` uses the existing watch lease replies.
`send(url, tls, body, signal)` accepts the unchanged Windows report envelope.
`persistSequence()` durably reserves the prepared report sequence before the
lease start, as in the existing reporter. The caller owns that sequence state
and must serialize or fence its own writes across owner changes. Keep the
connection open until active callbacks settle.

| Outcome | Meaning |
| --- | --- |
| `standby` | Caller lacks the current run slot. No reporter callbacks ran. |
| `idle` | Server returned no work. |
| `accepted` | Existing runner confirmed acceptance and SQLite committed the result marker. |
| `duplicate` | The operation already has a durable local result for this binding. |
| `superseded` | Owner changed before local completion. An already dispatched request may have reached the server. |

Transport, lease, storage, and cancellation failures propagate. The database
stores opaque IDs, the binding, the current revision and run slot, and accepted
operation IDs and sequences. Credentials, report bodies, account names, and
session contents stay in caller memory or their existing stores. The callback
adapter uses watch-once phase checks and records an accepted marker after the
runner succeeds. Intermediate phases stay in memory. Restart reconciliation
replaces the previous revision, including an abandoned run slot. In-flight
network requests cannot be recalled. If the process stops between server
acceptance and the SQLite commit, reconcile with the existing server receipt.
The read-only SQLite connection waits up to 1000 ms on a lock, matching the owner connection.

## PRD-468 synthetic registry proof

On Linux or macOS, run the Node tests with a Node version that supports
`node:sqlite`:

```sh
node --test integration/management/windows-reporter-secure.test.mjs integration/management/windows-reporter-handoff.test.mjs
```

Each child opens its own connection to the shared reporter database. IPC
connects the existing runner callbacks to a parent-owned `createRegistry`
using temporary SQLite files and synthetic fingerprints. The parent supplies
the fixture fingerprint at the registry API boundary. There are no sockets,
TLS handshakes, certificates, or HTTP authentication in this proof.

The race covers service versus tray and two contenders for the same tray
owner. It checks lease attempt, installation binding, operation, sequence,
single receipt, and the durable local result after reopening. The actual
registry returns idle for a completed watch. A separate assertion through the
reopened ownership state checks that the existing result cannot be overwritten.

The handoff holds the acceptance reply in IPC while ownership changes. An
old tray cannot commit locally after logout or release the new tray's slot.
SIGTERM after server acceptance leaves the local slot abandoned and the result
unrecorded. After registry reopen and owner replacement, the server receipt
survives and the same sequence is rejected. Re-registration fences the old
fingerprint, generation, and owner, and permits a fresh sequence for the new
binding. Sequence reservation is an in-memory fixture assertion. Recovery
here does not synthesize a missing local result from a server receipt.

## Switching between service and tray ownership

Ownership still checks the installation scope and the current revision on
every admission. A result belongs to one installation, organization, device,
registration generation and operation. Both scopes read that same result.
The final guarded SQLite insert checks both historical binding formats in one
statement, including when a caller attempts completion without a prior lookup.
Existing result rows stay intact. No database migration is required.

Before this change a service and a tray each recorded the same operation
after a scope switch. The retry claimed the task, persisted a second sequence,
started it and sent it again. The new tests require the retry to stop after
the claim. A different registration generation can use the same operation ID.

```sh
node --test integration/management/windows-reporter-scope-*.test.mjs
```

## Remaining

- Installer and Windows service/tray lifecycle wiring, ACL provisioning, and
  integration with the reporter's sequence store. The existing POSIX
  `report.mjs --watch-once` entry point keeps its platform guard.
- Validate real Windows service/tray startup, login, logoff, restart, ACL
  behavior, and certificate-backed transport before rollout.
