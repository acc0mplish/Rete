# PRD-608 local support channel

The PRD-594 preview resolver still scopes the operator and commits the stop
through the existing store. The local channel API has no production route.
Direct and relay are fixture labels for the same in-process MessageChannel.

- `openChannel(operator, id, kind, approvalId)` consumes one scoped host
  approval for the channel kind (`input` or `transfer`) and empty parameters.
- `queueFrame(operator, id, kind)` posts one fixed byte array. The host polls
  `receiveFrame(host, id, kind)` to claim it. Each operation rechecks the
  session fence and consent clock. The frame expires after 1000 ms on the
  next poll or enqueue. Timeout closes the channel and reopening requires
  a fresh approval. No user payload or device action is accepted.
- The operator stop fences delivery and reconnect immediately. An offline
  timeout is reported through `markUnreached` and leaves host cleanup pending.
  `receiveStop` discards each affected frame and closes its ports before
  persisting its cleanup evidence. Grant cleanup closes both channels.
  The operator must verify the issued receipt to confirm termination.

`hostTermination` and `operatorTermination` return scoped views with the same
stop ID, reason and cleanup evidence. `hostChannelActivity` observes the local
ports separately. The client formatter pairs matching projections using the
existing labels. Database reopen within the fixture process retains live
ports across renames and aliases. File channels use device, inode and birth
time scoped by organization, generation, session and kind. Stop state and
receipts persist in SQLite. A process exit destroys
the ports. The channel fixtures exercise database reopen within one process.

From the repository root:

```sh
node --test integration/management/support-channel.test.mjs integration/management/support-channel-restart.test.mjs
node --test integration/management/support-termination.test.mjs integration/management/support-termination-restart.test.mjs integration/management/support-session.test.mjs integration/management/support-preview.test.mjs integration/management/support-assignment.test.mjs
node --test client/tests/management/support-termination.test.ts
```
