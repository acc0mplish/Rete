# Synthetic organization control

PRD-447 exercises organization control in the web binary's unit tests. The
synthetic authority is compiled only for tests and must be explicitly activated
before registering a controller. Each authority owns its registrations, tabs,
handoffs, and sessions in memory. The personal console still uses its existing
identity loader.

- Controller identities are scoped to organization, issuer, subject, and
  registered controller. Each tab opening creates a fresh authority revision.
- A handoff binds that revision to one target. It expires after 15 seconds and is
  consumed once on a matching decision. A rejected scope leaves it available to
  the original scope until expiry or revocation.
- Tab replacement and logout discard pending handoffs and drop live command
  receivers for the affected revision. Role revocation also removes the actor's
  controller registrations and closes their sessions across tabs in that
  organization. Dropping a receiver discards queued commands and disconnects
  its Rust senders.
- Issuance and redemption clean up expired handoffs and disconnected sessions.
  Explicit cleanup uses the same in-memory sweep. The test caller supplies a
  monotonic time. Handoff expiry applies to redemption, while a live session
  remains active until its channel disconnects or its authority is revoked.

The synthetic sessions use bounded Tokio channels with unit messages. Production
identity verification, registration, routing, and remote session teardown are
outside this test model.
