# Independent synthetic support host

Use `createSyntheticSupport({ ..., independentHost: true })` with a dedicated
synthetic store. Enrollment persists the host mode per session and rejects
enrollment over an existing local stop. Standard callers retain the local
store path.

1. Attach with `connectHostFixture(host, sessionId)`. A session has one live
   peer across controllers. SQLite claims its random instance ID under
   the writer lock before launch. A second process cannot claim that
   session or submit work through a different peer. The returned disposer closes that specific
   child even if the store authority subsequently changes.
2. Approve and queue a sample through the existing channel API. Use
   `deliverHostFrame(host, sessionId, kind)` to hand the queued sample to
   the peer. The child accepts one fixed input sample and one fixed transfer
   sample. The handoff result only reports IPC submission.
3. Call `requestStop(operator, sessionId)` to persist the reconnect and
   work fence. Call `settleHostStop(operator, host, sessionId, stopId)` to
   request cleanup and await evidence. Scope is checked before dispatch and
   under the writer lock before settlement. The recipient clears its sample
   buffers and transfer timer, revokes further sample acceptance, then echoes
   the organization, generation, session, channel instance, stop ID and
   fresh attempt ID. Settlement compares the live IPC peer and the saved
   attempt under the same writer lock. The attempt ID becomes the durable
   receipt. A successful first settlement reports discarded samples as a
   bitmask (input 1, transfer 2).
4. Timeout or disconnect leaves cleanup unconfirmed and the stop unreached.
   Retry uses the same stop ID and a fresh attempt ID. A disconnected child
   must acknowledge a separate cleanup challenge and exit normally before
   replacement. The controller drains local channels and persists the release
   before another claim. A missing acknowledgement, crash or failed release
   write leaves the claim fenced indefinitely. PID and elapsed time confer
   no ownership. Reopening the store retains the stop and
   its fence. A replacement fixture can only settle after replying to a new
   cleanup request. Disconnect also clears buffers in the recipient.

The child runs a fixed Node fixture with IPC and ignored standard streams.
The bridge sends only fixed sample bytes and stop requests with opaque IDs.
This interface is local to the synthetic store and adds no application route.

Run from the checkout root:

```sh
node --test integration/management/support-host-owner.test.mjs integration/management/support-host-bridge.test.mjs integration/management/support-host-disconnect.test.mjs
node --test integration/management/support-{session,termination,termination-restart,consent,authority,clock,clock-rollback}.test.mjs
```
