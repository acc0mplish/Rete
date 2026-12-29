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
or another action string and pass it to `request(actor, tab, action)` with
the adapter's own identity and tab. Return HTTP 200 with the result DTO,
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
