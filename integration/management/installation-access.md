# Synthetic installation access

PRD-479 adds a local authority check for the report-watch handoff. The trusted
synthetic caller supplies the existing registry, an idle, dedicated connection
to the same temporary SQLite file, the organization, and a synchronous local
effect recorder. All journal and registry writers use that file. The recorder
runs under the SQLite writer lock and receives only the device ID, generation,
watch operation ID, and attempt number. It records an in-process test effect.

Verification requires an installed lifecycle with the exact enrollment sequence
and lifecycle revision. Registry readiness checks the active device fingerprint
and generation and rejects suspended reporting, an outage, or a sequence that
fails to advance the report. The watch must be waiting for the requested
operation. The registry claims the real lease, and the authority checks the
result against the watch and its attempt history before issuing an opaque
ticket. The watch revision pins the report-control revision and assignment
binding. Reports alone establish neither physical presence nor disposal.

Dispatch consumes the ticket once, rechecks the lifecycle, binding, watch and
lease, and calls the public lease start API. It repeats the authority checks on
the started attempt immediately before calling the local recorder. Each group
of reads uses SQLite's connection-local data version and then acquires
`BEGIN IMMEDIATE` on the same connection. A change during those reads, a lock
failure, an expired attempt, invalid history, or a stale binding blocks the
effect. The final writer lock stays held through the synchronous recorder.

The public lease APIs own their transactions. A claim or start can therefore
commit before a later authority check fails. Its registry history is preserved
and normal lease settlement applies. In particular, a started lease is not
proof that the synthetic recorder ran. Tickets live in memory and cannot be
reused after restart. Callers must supply current trusted scope and keep the
recorder synchronous, local, and free of registry writes.

The two adjacent tests use real registry and lifecycle APIs with temporary
SQLite files. Operational grants, asset presentation, network paths, and
deployment are outside this synthetic handoff.
