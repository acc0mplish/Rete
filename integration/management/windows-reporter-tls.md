# Windows reporter selection over mTLS (PRD-481)

## Included in this change

`windows-reporter-transport.test.mjs` connects the Windows reporter ownership
model to the existing HTTPS mTLS watch lease and report transports and to the
real management server report, lease, control, and deduplication paths.

`windows-reporter-tls.mjs` builds a temporary fixture with `tests/setup.py`:
a test CA, server certificate, registered `pc1` and `pc2` client certificates,
and a temporary registry database. It starts `startServer` on ephemeral
`127.0.0.1` ports only. `runWindowsReporter` uses
`openWindowsReporterState`, `sendWatchLease`, and `sendReport`; TLS keeps
certificate verification enabled (`rejectUnauthorized: true`). No external
network, real device credentials, Windows service installation, or system
permission changes are used.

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

## Verification

On Linux or macOS with Node (`node:sqlite` support), `python3`, and `openssl`:

```sh
node --test integration/management/windows-reporter-transport.test.mjs
```

## Gaps

This is a synthetic loopback proof. It does not install or exercise a real
Windows service or tray, Windows ACLs, OS logoff/login events, or certificate
rotation and revocation. The fixture's sequence reservation callback is a
no-op; wiring the production sequence store remains outside this test.
