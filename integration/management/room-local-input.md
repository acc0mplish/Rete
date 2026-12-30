# PRD-622 host-local synthetic pointer input

`room-local-input.mjs` is a host-local adapter over the real
`openSyntheticRoomControl` authority. It does not use OS input, network, a shell,
user data, callbacks, or new cryptography. The synthetic canvas is a fixed
192x128 in-memory surface matching the room display; only integer coordinates
`0..191` and `0..127` are accepted.

## Usage

Open the existing room registry with the host opt-in, five gates, Ed25519 public
key, synthetic clock, and trusted reader resolver. `openSyntheticRoomInput(options)`
opens that registry and attaches the canvas. The adapter creates its own
registry handle from the host options.

The returned frozen handle delegates `join`, `propose`, `approve`, `canControl`,
`remove`, `updateGates`, `demoteAll`, `close`, `timeline`, and `history` to the
registry. `move(membership, sequence, point)` delivers one pointer event:

```js
const moved = input.move(membership, 1, Object.freeze({ x: 40, y: 30 }));
const surface = input.canvas();
// { width: 192, height: 128, pointer: { x: 40, y: 30 }, deliveries: 1 }
```

## Input contract

`point` must be a frozen plain or null-prototype object with exactly the own
enumerable data fields `x` and `y`. Both descriptors are non-writable,
non-configurable, and have no getters or setters. Each coordinate is a safe
integer inside the canvas. Arrays, extra or symbol fields, inherited fields,
custom prototypes, accessors, non-enumerable fields, fractions, strings, NaN,
Infinity, and out-of-bounds coordinates are rejected without running a getter.
Invalid pointer data is rejected before admission and consumes no sequence.

The sequence is a positive safe integer strictly increasing per exact
membership. A valid new sequence is consumed even
when authorization is denied. Replayed, stale, invalid, lookalike, and foreign
membership sequences return `false` without a new admission row or delivery.

## Delivery and audit

Each move validates the pointer and captures its scalars before calling the
registry. The registry rechecks the signed grant, current membership, reader,
clock, expiry, and gates, then records one admission row. Only a `true` result
writes the pointer to the bounded in-memory canvas. The canvas `deliveries`
count tracks authorized admissions across all memberships. No callback or user
code runs after authorization. Pointer payloads are never written to
timeline or receipt history, only actor, generation, time, order, and result.

Transfers, revocations, departures, expiry, gate loss, host close, reader
replacement, and revocation or expiry observed during authority lookup
immediately block the next delivery. `demoteAll()` clears the
controller and advances the registry generation while keeping every viewer and
reader membership; all earlier approvals fail and a fresh host approval is
required. Pending proposals or the next viewer never grant control by themselves.

## Verification

From the repository root:

```sh
node --test integration/management/room-local-input.test.mjs integration/management/room-local-revocation.test.mjs
```

The tests open `openSyntheticRoomControl` through the adapter with real local
room readers and signed approvals. They cover exact pointer data, bounded
canvas accounting, payload-free audit order, replay and foreign memberships,
transfer races, replacement, revocation, expiry, all five gates, termination,
and host demotion.
