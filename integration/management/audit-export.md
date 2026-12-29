# PRD-456 local audit query and export

Create an audit operator with a writable `DatabaseSync` connection to the synthetic
registry database and a synchronous `verifyContext(principal, query)` dependency.
Initialize the registry with synthetic device audits enabled before creating the
operator. Use a dedicated connection without a caller-owned transaction.

The verifier returns null when it cannot establish trusted context. Otherwise it supplies the current
verified actor (`id`, `issuer`, `subject`, `role`), organization, site, group
(null if unassigned), device ID, generation, assignment binding, session/scope
revision, permission revision, query and export permission flags, and selected
team ID (null for a device-only query). It must validate organization, site,
group, active assignment and optional team scope against current authoritative
state. Revision values must change when their corresponding authority changes.
It can also supply a trusted device-chain checkpoint as `{ next, head }`. The
verifier must be synchronous, read-only, and keep its authorization decision
valid for the enclosing SQLite transaction. SQLite prevents concurrent writes
to the registry database during that transaction. Any authority outside that
database must provide equivalent consistency through the injected verifier.

Pass `{ id, generation, from, until }` to `operator.query(principal, input)`.
The half-open UTC epoch-millisecond window covers at most 30 days. Device rows
use registry receipt time and ascending chain order. Legacy rows without receipt
time are excluded. Add both `teamId` and `grantId` for the existing validated
team-book share and revoke projection for that exact target and grant. Admin
changes use their recorded time and follow device rows in descending ledger
order. The combined result is capped at 100 rows. A query above the cap fails
and can be retried with a narrower window. The device verifier uses its existing
bounded chain replay and honors the persisted retention anchor.

Pass the returned snapshot to `operator.export(principal, snapshot)` within
five minutes on the same operator. Export compares current actor, role,
organization, site, group, device generation and binding, team, revisions, and
permissions before rereading the source. Source changes invalidate the snapshot.
The JSON payload contains only the allowlisted row projection. Snapshots are
local, frozen, and invalid after operator restart.

The export receipt commits before the JSON payload is returned. The separate
SQLite ledger records server-generated correlation ID, verified actor where
available, timestamp, outcome, row count, and scope for a successful export.
Export receipts for denials and storage failures have zero rows and omit target scope. A failure to
commit a receipt blocks payload delivery. Receipts persist across restart.

For a verified administrator denied by a boolean permission flag, the private
`audit_permission_denials` ledger records the current issuer, subject, role and
validated scope with a server-generated correlation ID. Export writes both
records atomically. Query commits the denial before returning a generic 403.
An invalid context or forged preview cannot supply attribution. Neither request
metadata nor a previous preview can override the current verifier decision.

Device retention uses the existing expiry operation. Admin source retention and
receipt maintenance follow their respective ledger policies when defined.
