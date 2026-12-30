# PRD-592 session support verification

`session-support-state.test.ts` checks the pure support-session state machine:
desktop binding identity and connection epoch tracking, atomic stop/reentry
blocking, explicit client/host endpoint receipts, temporary grant and power
hold release receipts, stale reply rejection, and reconnect/replacement ABA.
It also covers snapshot reads during notification with no valid identity and
receipt keys such as `__proto__`. A binding change with outstanding resources
blocks reentry and pins the original owner for an explicit `requestStop()`.
Callbacks receive a frozen identity snapshot. If an already requested stop
becomes stale, its matching resource releases can still settle or retry.
Stale endpoint replies cannot certify a new session.

`session-support-bridge.test.ts` checks the opt-in synthetic bridge with fake
local callbacks only: disabled bridges are inert, hiding reuses
`prepareHiddenSession`, host support presence is unchanged by hiding, failed
evidence stays ending and retries only pending evidence, and duplicate-id
sessions stay isolated across late receipts and ABA.

`hidden-session-reentry.test.ts` exercises the bridge against the existing
`desktop()` fixture built from the production session/input paths. It verifies
that hiding releases held input while host support presence stays present, and
that stop finishes only after both endpoint, grant, and power-hold receipts.
All effects use local callbacks and the fixture link; no OS, permission, or
network operation runs.

Run from the repository root with Node.js 24:

```sh
node --test client/tests/session-support-state.test.ts client/tests/session-support-bridge.test.ts client/tests/hidden-session-reentry.test.ts
```

## PRD-641 store integration

Call `store.bindSessionSupport(session, { enabled: true, callbacks })` after
adding a desktop session with a valid transport generation. The returned
handle registers temporary grants and power holds. Read an immutable lifecycle
snapshot with `store.getSessionSupport(session)`.

Switching, parking, and hiding the console release controller input while
keeping host support present. `store.remove(session)` requests explicit support
end. A unique tab ID can also identify the target. With duplicate IDs and a
managed binding, pass the exact object. Pending end blocks reentry. Repeating
the request retries only missing evidence that can still be accepted.

Client and host callbacks own endpoint teardown. Grant and power callbacks own
their respective releases. The store accepts nonempty receipts from these
callbacks and removes the matching tab only after all required receipts arrive
for a current stop. It never calls the legacy disconnect or dispose path for
managed removal. A stale stop may still accept its resource releases. Missing
or stale endpoint evidence leaves the stop pending, and old evidence cannot
remove a replacement. Receipt strings in the fixture represent synthetic
evidence only.

From the repository root with Node.js 24:

```sh
node --test client/tests/session-support-binding.test.ts client/tests/session-support-state.test.ts client/tests/session-support-bridge.test.ts client/tests/hidden-session-reentry.test.ts client/tests/hidden-close.test.ts client/tests/parked-tabs.test.ts client/tests/session-visibility.test.ts
npm --prefix client run typecheck
python3 client/tests/browser/check_session_support.py
```

The browser command requires Playwright and local Chrome. It bundles the actual
store with stubbed tab and API dependencies, fulfills fixture requests locally
and rejects unexpected HTTP and WebSocket requests. The Node and browser paths
share the controlled receipt scenario.

## PRD-655 independent support host

From the repository root with Node.js 24:

```sh
node --test client/tests/session-support-host.test.ts
```

The production synthetic client bridge imports directly in Node. Its callbacks
use the management host fixture, which forks a local IPC recipient. A separate
read-only SQLite connection checks the server's persisted evidence. The client
endpoint uses the controller channel cleanup receipt after both channels have
closed. The host endpoint uses the accepted child attempt receipt. Grant cleanup
uses its own stored effect receipt. The client's hold is bound to the original
host owner and clears only after that owner acknowledges release and exits.

The test checks a missing receipt after timeout, rejects the obsolete attempt
and another session's stop, and verifies hide, blocked input and consent,
no reconnect, and exactly-once settlement of two independent sessions. The
existing update preflight checks one synthetic target per session, with busy
derived from that session's original host claim and its persisted release.
This covers per-session synthetic update eligibility. Host-wide scheduling,
physical power inhibition, native transport teardown, and actual update
application require separate validation.
