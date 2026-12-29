# Synthetic guest view

Call `createGuestView({ source, gates, now })` from the local harness only. Use
the exact source `https://rete-room-guest-fixture.invalid`, a millisecond clock
function, and set `includedInBuild`, `enabled`, `organizationAllows`,
`entitled`, and `supportsViewOnly` to `true`. Invalid setup returns
`undefined`. A gate loss or `close()` permanently disables that instance.

The trusted adapter assigns `operator` or `guest` after synthetic out-of-band
identification and maintains one stable server-side object per guest tab.
Keep both identities and tab objects in the adapter. Issue or revoke the
fixture guest's invitation with `issue(operator)` or `revoke(operator)`.
Both return booleans. The invitation expires after 60 seconds and can grant
access once. The joining tab holds access until leave, revocation, gate loss,
or close.

Serve the plain `/guest` link and intercept `POST /api/guest-view` at the same
fixture origin in isolated Playwright contexts. Accept JSON `{ "action": "join" }`
or another action string and pass it to `request(actor, tab, action, expected)` with
the adapter's own identity, tab and expected revision. Return HTTP 200 with the result DTO,
including `{ "status": "denied" }`. Successful actions return `joined`,
`frame`, or `left` as the status. Frames carry only `sequence`, `column`,
and `row` in addition to status. The sequence starts at 1 per membership and
the tile cycles through a 6-by-4 grid. Keep invitations and memberships inside
the server library. The fixture uses no URL credentials, cookies, service
workers, WebSockets, real screenshots, or external connections.

Run the server tests from the repository root.

```sh
node --test integration/management/guest-view.test.mjs integration/management/room-guest.test.mjs
```

## Signed synthetic pointer

Pass the fixture host's Ed25519 public key as `hostApprovalKey` to enable
the action registry. The host adapter uses `proposeAction(operator, revision)`,
signs the proposal with an expiry using `signRoomApproval`, then calls
`approveAction(operator, token, revision)`. `revokeAction(operator, revision)` retires that
approval while preserving view access. The private key, token, participant
handles and tab handles stay in Node.

The action fixture adds a `guest-actions=synthetic` document meta marker
and routes `POST /api/guest-view/action` to `requestAction`. The request
carries `{kind, sequence}` plus the revision header. The broker supplies
the actor and tab from the intercepted request. The current participation
and latest confirmed frame are required on every action and status read.
The response echoes revision and sequence with a decision receipt. Approval
exposes one button that paints a circle inside the current synthetic SVG.
Device, file and shell requests always deny. The host harness pushes
expiry and revocation to the matching document and the view also polls signed approval
status. View refresh, leave, invalidation and replacement clear the pointer.

Run from the repository root with local Node, client dependencies, Python
Playwright and Chrome already installed.

```sh
node --test integration/management/guest-action-bridge.test.mjs integration/management/guest-view.test.mjs integration/management/guest-control-grade.test.mjs integration/management/guest-control-revoke.test.mjs
node --test client/tests/guest-view-actions.test.ts client/tests/guest-actions.test.ts
source /Users/yong/DEV/Rete/.local/rete-forge/activate && node --test client/tests/guest-view-build.test.ts
source /Users/yong/DEV/Rete/.local/rete-forge/activate && python3 -B integration/management/tests/acceptance/guest_actions.py
source /Users/yong/DEV/Rete/.local/rete-forge/activate && python3 -B integration/management/tests/acceptance/guest_view.py
```
