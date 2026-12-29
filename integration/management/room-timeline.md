# PRD-569 synthetic room control timeline

The host-local adapter opens `openSyntheticRoomControl` with the existing host opt-in,
five gates, signing key and trusted reader resolver. Use `propose` and `approve` for
the signed transfer. The installed grant remains tied to the exact membership and
its original signed scope. Pending approvals are invalidated by registry generation
changes as before.

`admitTestAction(membership, sequence)` returns a boolean after refreshing reader
authority and checking the active signed grant. The sequence is a positive safe
integer, strictly increasing per exact membership. A valid new sequence is consumed
even on denial. Invalid, replayed and foreign claims return false without an
admission row. The method has no action payload or dispatch path.

`timeline(membership)` is a host-local audit read keyed by the exact object returned
by `join`. Each timeline contains that membership's admissions and handoffs involving
it. Exact old membership objects retain redacted audit access after revocation or
close. Replacements start empty. Keep the registry handle and membership objects
inside the host fixture. Render only the frozen projection using
`RoomControlTimeline`.

Rows are ordered by a per-timeline sequence and carry a synthetic clock value in
milliseconds. Admission rows contain the viewer slot, join generation and outcome.
Transition rows carry old and new viewer slots and join generations, and the
outcome. Each membership retains its latest 64 rows. Approval tokens, room IDs and
input data are excluded from both projections. `history()` retains its existing
event and generation contract.

## Authority and time

The synchronous host owns frozen local readers and memberships. Admission checks
the signed grant, checks the incumbent before transfer, then resolves peers and
the incumbent into one immutable authority snapshot. The resolver must provide
a consistent registry view for that snapshot. A resolver changing an earlier
binding must retire its local reader synchronously. The last clock read after
all lookups is the commit time. It must be a pure monotonic read with no changes
to authority. Equal times are valid. Expiry at that instant precedes denial.
Reentry during resolution fails closed. Only the outer admission can record its
own sequence and outcome.

## Local synthetic verification

From the repository root, with local Node dependencies and Python Playwright plus
Chrome already provisioned:

```sh
node --test integration/management/room-{approval,binding,control,timeline,timeline-gates}.test.mjs client/tests/room-{events,timeline}.test.ts
npm --prefix client run typecheck
source /Users/yong/DEV/Rete/.local/rete-forge/activate && python3 client/tests/browser/check_room_timeline.py
```

The browser check bundles the real React component with KLIC CSS and feeds it
redacted snapshots from the registry. It checks Korean and English at 320px using
intercepted fixture assets in an offline Chrome context. The component is exposed
through this synthetic fixture. Production room navigation and transport are
outside the edited paths.
