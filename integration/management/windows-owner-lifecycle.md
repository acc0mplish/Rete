# Windows reporter owner lifecycle (PRD-523 #67)

## Scope

`windows-owner-lifecycle.mjs` is an adapter over the existing
`openWindowsReporterState` store and `runWindowsReporter` callbacks. It does not
create a second store and does not change the existing APIs. The existing
SQLite tables, revision CAS, active run slot, and accepted result markers remain
the only durable authority.

The controller supplies trusted lifecycle observations. The adapter validates
each observation, fails closed on stale, contradictory, malformed, or racing
input, and only calls `runWindowsReporter` for the owner selected by that
observation. It does not execute commands, inspect real Windows services or
user sessions, change permissions, or use the network. Tests use temporary
SQLite files and the real synthetic registry only.

## Trusted event

Every event is a full observation of one installation with exactly these keys:

```js
{
  kind: 'lifecycle',
  binding: { installation, organizationId, id, generation, scope },
  expectedRevision: null, // or the last observed ownership revision UUID
  mode: 'system',         // must match binding.scope
  service: { active: true, instance }, // system activation; { active: false } or null rules below
  session: { active: true, sessionId, instance }, // current user session and tray
}
```

Rules enforced by the adapter:

- `binding` fields and identifiers use the same validation as the state store.
- `mode` must equal `binding.scope`, so an installation mode change is explicit
  in the approved binding and cannot be inferred from a stale event.
- In `system` mode, `service` is required. An active service selects a
  `service` candidate. An inactive service clears ownership. A user session
  may be present for observability but a tray never owns a system installation.
- In `user` mode, `session` is required. An active session selects one `tray`
  candidate for the current session. An inactive session clears ownership. A
  service activation in user mode is ambiguous and rejected.
- Active service and active session objects must include their opaque instance
  UUID. Active sessions also include an opaque session UUID. No account names,
  credentials, or session contents are stored; only the existing owner
  instance and binding columns are written.

The controller must serialize lifecycle observations per installation or
retry after re-reading authoritative lifecycle state and the current revision.
An observation with the wrong `expectedRevision` is stale and never overwrites
newer state. Two concurrent tray changes with the same expected revision can
only apply one CAS winner; the loser fails closed. Logoff and relogin replace
the revision, so a late event or old reporter instance cannot take the new
state or commit a result.

## Results

`applyWindowsLifecycleEvent(ownership, event)` returns one of:

| Result | Meaning |
| --- | --- |
| `selected` | CAS committed; contains `binding`, `candidate`, and new `revision`. |
| `cleared` | CAS committed a cleared owner; contains `binding` and new `revision`. |
| `stale` | `expectedRevision` did not match the current revision; no write. |
| `conflict` | CAS lost without an observed revision change; no write. |
| `invalid` | Malformed or untrusted event shape or failed store validation; no write. |
| `ambiguous` | Contradictory or incomplete lifecycle facts; no write. |

`runWindowsLifecycleReporter(ownership, event, callbacks)` applies the event
first. For `selected` only, it passes the selected binding, revision, and
candidate to the existing `runWindowsReporter` with caller callbacks
(`url`, `tls`, `body`, `signal`, `lease`, `send`, `persistSequence`), and
returns the selection plus `outcome`. For `cleared`, `stale`, `conflict`,
`invalid`, and `ambiguous` it calls no reporter callback.

## Tests

```sh
node --test integration/management/windows-owner-lifecycle.test.mjs \
  integration/management/windows-owner-restart.test.mjs
```

`windows-owner-lifecycle.test.mjs` opens a real temporary ownership database
and registry. It covers system service selection with session noise, user login,
logoff, relogin, concurrent tray launches, stale and ambiguous events, and
rejection of late old-instance reports.

`windows-owner-restart.test.mjs` recreates separate ownership and registry
connections across restarts. It covers an in-flight delayed send superseded by
logoff, abandoned old revisions after restart, duplicate report competition and
server sequence rejection, persisted local result fencing, and generation plus
mode replacement excluding the prior binding and certificate fingerprint.

Real Windows service installation, OS login events, ACL provisioning, and live
certificate transport remain outside this synthetic proof.
