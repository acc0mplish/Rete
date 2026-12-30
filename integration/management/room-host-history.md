# PRD-639 host room audit

The host that opens the synthetic registry or local-input adapter can call
`hostHistory()` on its existing handle. Keep that handle on the host.
Readers and membership objects gain no audit capability. The UI takes only the
frozen event projection. The existing `timeline(membership)` and `history()`
retain their contracts.

The audit retains the latest 64 events in room sequence order. An entry records
the viewer slot and join generation copied at successful join. A handoff
records both slots after signed approval. Demotion records the host operation
and retains memberships. Removing the controller clears control before its
leave row. Closure clears control, records remaining leaves in entry order,
then appends one terminal row. The host may still read the retained rows.
Admission uses the existing sequence and authority checks. Results for
memberships that already left may appear in the original membership timeline
without adding rows to the room audit.

A trusted reader replacement is recorded when detected. If resolution supplies
neither an active replacement nor the old reader's terminal cause, the leave
uses `reader-invalidated`. A later successful join creates its own entry.
When a peer replacement advances the registry generation, the existing
controller loses approval after the peer's replacement leave and before the
new entry. Fresh approvals can establish and transfer control again.
Deliberate host demotion then records a revocation and a separate demotion row.
The audit stores sequence, synthetic time, event kind, outcome, and immutable
viewer slots and join generations. It carries no input data or credentials.

## Local synthetic checks

Run from the repository root with existing dependencies, Playwright and Chrome.

```sh
node --test integration/management/room-{approval,binding,control,timeline,timeline-gates,local-input,local-revocation,host-history}.test.mjs client/tests/room-{events,timeline}.test.ts
npm --prefix client run typecheck
source /Users/yong/DEV/Rete/.local/rete-forge/activate && python3 client/tests/browser/check_room_timeline.py
```

The offline browser fixture renders both projections in English and Korean at
320px with the KLIC tokens. Its snapshots come from synthetic authority and
admission operations. It checks row order, replacement generations, stale
admissions, room termination and truncation without a public route.
