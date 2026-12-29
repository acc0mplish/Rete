# Synthetic installation lifecycle

PRD-458 adds an internal journal on an idle connection to an initialized registry
SQLite database. The caller supplies a trusted organization and allowed-site set.
The target supplies the asset ID, device ID, site ID, and generation. The fixture
inventory uses one stable ID for both asset and device. Reads and writes resolve
the active installation, used certificate, assignment, assignment witness, and
latest enrollment event together in one transaction. Planned assets, retired
installations, incomplete links, and out-of-scope targets return the same 404.

The baseline state is `installed` on the strength of the registry enrollment
event. The enrollment proof includes the event sequence and kind and distinguishes
first enrollment from re-enrollment after an older generation. The baseline
describes the registered installation. Physical presence requires its own proof.

| Action | Allowed prior states | Result | Required proof kind |
| --- | --- | --- | --- |
| pause | installed | paused | operator-attestation |
| mark-lost | installed, paused, awaiting-physical-check | lost | operator-attestation |
| request-physical-check | paused, lost | awaiting-physical-check | operator-attestation |
| confirm-present | awaiting-physical-check | installed | physical-presence |
| record-disposal | awaiting-physical-check | disposed | disposal-attestation |

Each write records the action, resulting state, revision, enrollment sequence,
operation UUID, and opaque proof UUID. The trusted synthetic caller supplies the
attestation kind and reference. The journal validates the envelope and applies
each proof reference once per generation. It does not independently verify a
physical inspection. Exact replay returns the original event while the binding
is still visible. Before reads, replay, or append, the journal walks every
revision from 1 in order, starting at `installed` and applying the same rules
as a new write. It checks the stream identity, binding, enrollment sequence,
contiguous revisions, resulting states, proof kinds, and the validity and
uniqueness of operation and proof UUIDs. Invalid history returns the same 404
as an inaccessible target, even after restart. Only the newest 20 events are
returned, newest first. Conflicting replay, stale revision, stale
enrollment, and invalid transitions fail before an event is committed.

The journal is append-only. Its scope is organization, device, and generation,
with each event pinned to the assignment binding and enrollment sequence. If a
site move invalidates a binding with recorded history, the lifecycle returns 404
for that generation, including after a move back. This preserves the prior
state without disclosing its history through the new assignment. A registry
re-enrollment into a fresh generation establishes a new baseline and keeps
previous journal rows inaccessible through this interface.

Disposal records an attestation as a terminal journal state for the generation.
The journal issues no disposal command. Reports, report delays, and restarts
cannot change lifecycle state. Registry administration, remote controls, and
operational access remain outside this synthetic implementation.

The adjacent tests use temporary databases initialized by the real registry.
They cover scope and broken links, stale and fresh reports, exact and conflicting
replay, rollback and retry, retirement, re-enrollment, site moves, and reopening
both registry and journal connections.

## Deletion refusal receipts

`record(access, target, input)` accepts a `delete-record` attempt only for the
current resolved enrollment and lifecycle revision. The caller supplies the
authenticated scope and a bound `operator-attestation` with an opaque proof
UUID. The journal validates the same envelope used for retirement. Operation
and proof UUIDs are reserved across lifecycle events and refusal receipts in
the installation generation.

The refusal receipt commits before the caller gets
`409 installation-history-retained`. An exact retry at the same revision
returns the same refusal without inserting another row. After a lifecycle
advance the request is stale and its existing receipt remains readable.
`readRetentionReceipt(access, target, operationId)` uses the current scoped
installation binding and returns the action, outcome, operation UUID,
enrollment sequence, and attempted revision. The proof reference stays
internal. Receipts contain no account identifiers, credentials, or request
payload. An inaccessible receipt returns 404. Invalid receipt metadata or a
failed write prevents the retained response. The receipt checksum detects
accidental changes to stored fields.

Refusal records an attempt and leaves lifecycle revision, grants, and user
records intact. Management release, removal attestation, and retirement
remain separate lifecycle events. None schedules or triggers automatic
deletion. Re-enrollment retains prior receipts on disk and starts a fresh
generation with its own scoped lookup.

A refusal at revision zero does not start a lifecycle journal. After a verified
site move the new binding can start its own journal with the current grant and
enrollment sequence. Earlier receipts return 404 even on a move back. Their
operation and proof UUIDs remain reserved throughout that generation.
