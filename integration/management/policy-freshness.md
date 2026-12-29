# PRD-568 policy freshness

`createPolicyFreshnessReader` is a read-only sidecar for scoped device detail.
It checks the live registry administrator, organization permission, requested
scope revision and device visibility before reading policy sources. The existing
detail response and its `device.policyEvidence` retain their shape. The optional
`policyFreshness` field is on the sidecar response.

The issued source supplies the current published snapshot for the requested
scope. The reader checks the manifest digest, publication audit, target site,
group and enrollment generation. The applied source supplies the authenticated
latest installation report, including its organization, device, enrollment
generation, scope revision, module, version, digest, sequence, server receipt,
device observation time, action and last revocation sync. Its adapter must
verify provenance upstream and read the current binding and release head
consistently with registry detail. Digest agreement alone provides record
integrity. The delivery acknowledgement and the existing version-only policy
observation provide no applied proof for this sidecar.

A report must match the current issue and latest eligible registry receipt.
Receipt age, sequence, suspension and collection outage can invalidate observed
application independently of issuance. Missing sync stays unknown. Late reports
of prior releases and stale sessions cannot supply current evidence.

Expiry and revocation sync use independent clocks at PolicyStore's whole-second
granularity. Exactly 72 hours stays within retention. The next second crosses
the boundary. The five PRD-3 §9 risky modules show conditional
`policy_denied` (4) for an allow when either clock is stale. The applied row
shows the reported action at receipt time. The stale rule retains denies and
constraints. These rows carry no grants, control actions or enforcement.

`PolicyEvidencePanel` accepts a sidecar projection with the caller's current
scope and latest receipt. The caller must drop it on refresh, permission loss,
organization or device change. Current management routes and the desktop report
protocol do not supply this sidecar. The Chrome fixture feeds synthetic
responses to the actual panel. The registry tests use synthetic trusted readers
and the actual registry detail path.

From the workspace root, with local dependencies and Chrome already installed:

```sh
node --test integration/management/policy-freshness.test.mjs integration/management/policy-detail.test.mjs
node --test client/tests/management/policy-freshness.test.ts
python3 client/tests/browser/check_policy_freshness.py
```
