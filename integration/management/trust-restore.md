# Organization trust restore

`recoverTrustLedger(options)` checks a candidate registry SQLite file and
revocation store before returning the existing revocation policy status.
The caller supplies the organization ID, registry path, candidate store,
current host roster, and two trusted sources from outside the restore set.

- `evidence.trustCheckpointProvider` synchronously reads the latest verified
  checkpoint for the requested organization. An independently retained
  `openTrustEvidence` ledger implements this interface.
- `trustedRevocations` supplies the independently retained, complete
  organization revocation history, including the exact revision of each
  retired key. It uses the existing revocation store interface.

Keep the trusted sources and current roster outside the candidate backup
and restore process. Reads must provide current verified evidence. An
older copy of every source cannot establish freshness. Hold the restore
set stable and coordinate evidence updates while deciding recovery.

The candidate registry is read in a read-only SQLite transaction.
Its organization, revision and key pair must match the trusted checkpoint.
Every retired key must have a matching organization, revision and key in
both revocation histories. Missing or changing evidence, old snapshots,
and divergent histories fail with `503 unavailable`. This leaves existing
rollout advancement behavior available through the regular checkpoint path.

The recovery result carries status only. An active revocation blocks
enrollment and pending approvals even after host termination completes. A
receipt for another organization, generation or revision cannot clear a
current host's pending termination. `recordRecoveredHostTermination` uses
the existing transactional receipt write and checks recovery again before
returning status. If the write commits but a later evidence read fails,
recovery stays unavailable and a retry can recognize the persisted receipt.

This integration operates on temporary databases and synthetic identities
in the fixtures. Service startup, live sessions and deployment are outside
this recovery entry point.
