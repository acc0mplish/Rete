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
