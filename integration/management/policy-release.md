# Local policy release

PRD-470 records synthetic organization policy snapshots in the local registry
SQLite file. Versions increase across the organization. Each snapshot contains
the preview draft, resolved target IDs, sites, groups, installation generations,
decisions, and the original target edit versions. Publication records the
approved snapshot and its audit receipt in one transaction. Historical rows
are append-only through the controller and guarded by SQLite triggers.

Open the synthetic registry first, then pass it and the same filesystem path to
`createPolicyRelease({ path, registry, organizationId, resolveGrant, clock })`.
The local caller owns both handles and closes the controller before the
registry. Registry reads use a separate connection while the release connection
holds the SQLite writer lock. Use a trusted synchronous grant resolver that
returns fresh `{ source, organizationId, member, revision, issuedAt, expiresAt }`
for an opaque local login reference. The resolver owns account and login
liveness, including revocation. Callers must keep the registry, path and
resolver paired. The SQLite file and schema are trusted local infrastructure.

- Request with `request(requesterRef, input)`. Input is
  `{ source, apply, version, notBefore, expiresAt, restoreFrom, draft }`.
  Use `synthetic-organization-policy` as source, `snapshot-only` as apply mode,
  integer Unix milliseconds for times, and `null` for an ordinary release's
  `restoreFrom`. Draft uses the existing policy preview input shape.
- Approve and publish with `approve(digest, requesterRef, reviewerRef)` and
  `publish(digest, requesterRef, reviewerRef)`. Both require current admin
  grants. Independence uses issuer and subject. The requested digest binds
  policy, targets, version, source, mode and window. Publication also checks
  grant revisions, membership and targets, and requires the same approval.
  A registry restart invalidates pending work. Completed snapshots survive.
- Retrieve historical snapshots with `snapshot(adminRef, version)`. To restore,
  submit the earlier version as `restoreFrom` with its settings and target
  scope and current edit versions. Choose a version above the latest
  publication, then obtain fresh approval.

Receipts store pseudonymous actor hashes and grant binding digests. Login
references, raw issuer/subject values, grant revisions and certificate
fingerprints are omitted. The controller records preview decisions only.
Operational grants, device dispatch and web routes are outside this module.

Synthetic coverage is in `policy-release.test.mjs`, `policy-review.test.mjs`,
and `policy-restore.test.mjs`.
