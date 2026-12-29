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

## Remaining

- Installer and Windows service/tray lifecycle wiring, ACL provisioning, and
  integration with the reporter's sequence store. The existing POSIX
  `report.mjs --watch-once` entry point keeps its platform guard.
- Execute the synthetic tests in `windows-reporter.test.mjs` and
  `windows-reporter-recovery.test.mjs`. They use separate connections to an
  on-disk database, reconnect after an abandoned run, and cover owner turnover,
  late acknowledgement, and single completion. Synthetic report envelopes use
  fixture IDs and a version marker. Transport callbacks use no sockets.
- Validate independent OS processes and real Windows service/tray startup,
  login, logoff, restart, and ACL behavior before rollout.
