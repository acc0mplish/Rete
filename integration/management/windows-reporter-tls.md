# Windows reporter selection over mTLS (PRD-481)

## Included in this change

`windows-reporter-transport.test.mjs` connects the Windows reporter ownership
model to the existing HTTPS mTLS watch lease and report transports and to the
real management server report, lease, control, and deduplication paths.

`windows-reporter-tls.mjs` builds a temporary fixture with `tests/setup.py`:
a test CA, server certificate, registered `pc1` and `pc2` client certificates,
and a temporary registry database. It starts `startServer` on ephemeral
`127.0.0.1` ports only. The fixture calls the production `runDurableWindowsReporter`
entry point from `report.mjs` with `openWindowsReporterState` and the existing
`sendWatchLease` and `sendReport` transports. TLS verifies certificates.
No external network, real device credentials, or account data are used.

The system-scope test checks that a service owner reports while a tray
candidate stays in standby. The accepted flow completes the server watch and
records the local reporter result. Re-posting the same sequence over mTLS is
rejected with HTTP 409 and does not add report history.

The user-scope test checks that:

- the `pc2` certificate is rejected for `pc1` at both lease and report paths,
  leaving `pc1`'s watch waiting and no local result committed;
- suspending reporting interrupts the watch and blocks the reporter, and
  resuming after logoff and a fresh tray login (a new owner revision) succeeds;
- a duplicate report sequence is rejected with HTTP 409, and after restarting
  the server against the same temporary database the accepted history and watch
  remain, the duplicate is still rejected, and the next sequence is accepted.

## Durable admission (PRD-685)

Pass the approved registration binding, current owner revision and candidate
from the trusted lifecycle controller to `runDurableWindowsReporter`. Pass
the report envelope with its sequence omitted to allocate the next local
sequence. The runner acquires the owner slot before claiming a watch. After
the claim it reserves a sequence in the owner database with SQLite
`synchronous = FULL`. Reservation verifies the owner revision and active run
in the same write transaction. The existing HTTPS sender queues its request
under the same owner fence after verifying the committed reservation.

The installation UUID, organization, registration ID and generation key the
sequence floor. Certificate fingerprint pins the reservation to the
registration credentials. Tray login, service selection, and restart share
the floor. Re-enrollment uses its own generation and preserves older floors.
Existing accepted SQLite results contribute to the floor across both scopes.
Ordinary reporting continues to use its certificate-bound JSON state and
existing lock. Deploy this Windows runner with a single approved installation
store per registration. Carry the known high-water mark into any migration
from the ordinary reporter before switching to automatic sequence selection.

A rejected reservation cannot start the lease or send. A failure after commit
consumes the sequence. Local operation deduplication and server receipts
protect accepted reports across reopen. The new tests hold real claim and
start replies across owner changes, inject a rejected SQLite insert and reject a
real mTLS report after reservation, and compare the durable sequence, one registry device
entry for the registration, and one accepted result after restart.

## Verification

On Linux or macOS with Node (`node:sqlite` support), `python3`, and `openssl`:

```sh
node --test integration/management/windows-reporter-transport.test.mjs \
  integration/management/windows-reporter-durable.test.mjs
```

## Gaps

This is a synthetic loopback proof. It does not install or exercise a real
Windows service or tray, Windows ACLs, OS logoff/login events, or certificate
rotation and revocation. A queued HTTPS write can still arrive after
handoff. If the process exits after remote acceptance and before local result
commit, the registry receipt remains authoritative. The local runner does
not recreate that marker. The restart tests reopen SQLite connections.
