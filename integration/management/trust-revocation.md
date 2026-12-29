# Organization trust revocation and host termination

The management integration can record the revocation of a previous
organization trust key without changing live organization trust, relay pins,
or session secrets. A revocation record is stored in its own SQLite file, so
it can be compared with the existing trust checkpoint and rollout state.

## Modules

- `trust-revocation-store.mjs` owns the append-only revocation ledger and host
  termination confirmations. It accepts an explicit synthetic SQLite path and
  binds the file to one organization ID. Updates, deletes, and replacements
  are rejected by SQLite triggers. Opening an existing store checks the
  organization and installs guards for revoked key and confirmation rowid
  conflicts. These guards also apply with `recursive_triggers = OFF`.
  Confirmations store the device ID, generation, revision and revoked key ID.
  No session secret, token or rights grant is written.
- `trust-revocation.mjs` evaluates a scoped synthetic context against an
  existing trust checkpoint. It accepts either a raw checkpoint
  (`retiredKeyIds`) or the parsed checkpoint returned by
  `readTrustCheckpoint` (`retired` set).

## Revocation state

`evaluateTrustRevocation` consumes the scoped `organizationId`, the existing
checkpoint, the independent revocation records, and the scoped host list.
When a revocation is active and present in the checkpoint retired set:

- `enrollment.blocked` and `pendingApprovals.blocked` are `true`.
- Each connected host appears in `pendingTermination` until a valid
  generation-matching confirmation exists for the active revocation revision.
- Disconnected hosts are reported as `disconnected` and do not hold
  termination open.
- `termination` is `pending-termination` while any connected host is missing a
  confirmation, otherwise `complete`. Enrollment and pending approvals stay
  blocked while the revocation record is active.
- The result contains only status information. It never includes rights,
  grants, tokens, or session fields.

`evaluateTrustRevocation` fails closed with `503 unavailable` when the
checkpoint or revocation records belong to another organization, when the
checkpoint revision is behind a revocation record, when a revoked key is not
in the checkpoint retired set, or when scoped hosts are malformed.

## Host termination confirmation

`classifyHostTermination(confirmation, context)` distinguishes:

- `matched`: same organization, current revocation revision, and current host
  generation.
- `duplicate`: an identical confirmation for the same device, generation, and
  revocation revision already exists.
- `foreign`: the confirmation carries another organization ID.
- `stale`: an old revocation revision, an old host generation, or an unknown
  device in the scoped context.
- `missing`, `invalid`, or `no-revocation` for absent or unusable input.

The classifier uses the latest organization-scoped record from `revocations`.
An explicit `revocation: null` supplies an inactive context. A supplied record
must agree with the latest entry when a ledger is also supplied, and an active
record requires checkpoint evidence of retirement.

`applyHostTermination(store, confirmation, context)` stores only `matched`
confirmations. Caller-supplied `confirmations` inform the standalone classifier
only. Inside `BEGIN IMMEDIATE`, the store reads its full revocation history
and checks the persisted receipt for the device, generation, revision and
revoked key in this organization. Only an exact stored match is a duplicate.
A different head revision or key returns `stale` without writing. Before
duplicate handling or insertion, the checkpoint must cover every stored
revision and retired key. With an explicit current `revocation`, the caller
may omit `revocations`. If supplied, the list must match the entire stored
history by organization, revision and key after sorting. Missing evidence
or inconsistent history fails with `503 unavailable`.
Stale and foreign confirmations do not clear pending termination.
A replacement host generation needs its
own confirmation even if the previous generation already acknowledged the
same revocation.

## Restoring old records

`reconcileTrustRevocation(db, organizationId, checkpoint, store)` reads the
existing `trust_rollout_state` from the registry SQLite database and compares
it with the trusted checkpoint (for example an `openTrustEvidence` ledger) and
the independent revocation store. A restored registry backup whose rollout
revision is older than the checkpoint or revocation fails with
`503 unavailable` during reconciliation. Every entry must belong to the
organization, be at or below the trusted checkpoint revision, and appear by
key ID in its retired set. A matching latest key cannot cover an omitted
earlier key. The revocation store cannot supply its own checkpoint.
Old confirmations do not satisfy a new revocation revision.

Synthetic fixtures cover restored old registry records, missing host
acknowledgement, duplicate and stale confirmations, and mismatched
organizations. These tests do not transfer trust between organizations,
relax relay pinning, or alter real sessions.
