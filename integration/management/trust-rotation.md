# Local trust rotation

`createTrustRotation` takes an organization ID and three existing, distinct
SQLite files through `registryPath`, `evidencePath`, and `revocationPath`.
Use the trusted registry and independent checkpoint and revocation ledgers.
File identities are pinned for the lifetime of the orchestrator. The API is
synchronous and scoped to the whole organization, across every site.

- `revoke()` returns true for a new append and false for an already recorded
  transition. It requires an active rollout exactly matching the checkpoint.
  At revision N the independent checkpoint must retire the previous key of
  revision N-1, keep the prior retired set, and promote the prior target to
  the new previous key. The revocation is recorded at revision N. Every
  current binding must report the revision N target key through the registry
  rollout reporter. Missing reports, replacements without a new report,
  outdated or future timestamps, suspension, and outage block the append.
  The earlier retired keys must already be in the revocation ledger.
- `status()` projects enrollment, pending approval, and host termination
  state from the existing revocation store. A recorded revocation keeps
  enrollment and pending approvals blocked, including after withdrawal.
  Connected hosts remain pending until their generation has a stored receipt
  for the active revocation. A trusted disconnected host remains distinct.
- `confirm({ organizationId, deviceId, generation, revision })` accepts
  `matched` or `duplicate` through the existing store. It requires a
  synchronous `readTrustedTermination(expected)` dependency independent of
  the submitted confirmation. The reader returns its independently verified
  record with those four fields and the expected `issuer`, `revokedKeyId`,
  `site`, and `binding`. The issuer is configured as `terminationIssuer`.

An optional synchronous `readAuthoritativeSnapshot(organizationId)` returns
`{ organizationId, hosts }`. Each host contains `id`, `generation`, `site`,
`binding`, and `connected`. The snapshot must match the complete active
registry cohort exactly. Its connection flags affect termination status.
Without this trusted dependency, all active registry hosts count as connected.
Both readers are local trust boundaries. Configure them from trusted sources
and keep their values stable during each synchronous operation.

Registry and checkpoint writer locks protect local evidence through the
revocation or confirmation write. The revocation store enforces monotonic
appends and checks the confirmation head and history in its own transaction.
The orchestrator models local state only. SQLite files must remain in place
during an operation. Detecting a rollback of the trusted revocation ledger
itself requires evidence outside that ledger.

Run the synthetic suites from the repository root:

```sh
node --test integration/management/trust-rotation.test.mjs integration/management/trust-rotation-restart.test.mjs
```
