# Synthetic support termination (#82)

`createSyntheticSupport` lists direct and relay sessions within the operator's site scope.
The assigned operator requests a stop, which commits the reconnect and consent fence
before the host can clean up. Marking the host unavailable leaves the stop unconfirmed.
A host call requires the current organization generation, session binding, host identity,
and matching stop ID. A generation change fences older callers and receipts.

The dedicated synthetic SQLite session row contains the effects and their evidence.
`receiveStop(host, sessionId, stopId, component?)` clears the synthetic pending-input or
ongoing-transfer flag, or records revocation of the session's temporary grant. Select a
component with `input`, `transfer`, or `grant`. Omit it to complete all remaining
components. Each confirmed effect keeps its original evidence on retry. SQLite rolls back
new effects together with any receipt write that fails. The grant marker refers to the
grant in the immutable session binding. Existing consent proofs become unusable when
the stop fence commits, including while grant cleanup is still pending on the host.

The host reply has a null receipt until every component has durable evidence. The assigned
operator confirms termination using the exact issued receipt. Failed confirmation leaves
cleanup evidence available for retry after reopening SQLite. Legacy stop receipts require
fresh host evidence before the list can show verified termination.

The KO/EN panel consumes the site-scoped list projection. The standalone browser fixture
covers active direct and relay sessions, offline and partial cleanup, receipt verification,
and confirmed termination. The panel has no route or transport dependency.

From the repository root, run the backend and client fixtures locally:

```sh
node --test integration/management/support-*.test.mjs
node --test client/tests/management/support-termination.test.ts
```

For the isolated browser fixture, source DEV-Cache activation in the same shell first.
The fixture requires the installed client dependencies, Python Playwright, and Chrome.

```sh
source /Users/yong/DEV/Rete/.local/rete-forge/activate &&
  python3 client/tests/browser/check_support_termination.py
```
