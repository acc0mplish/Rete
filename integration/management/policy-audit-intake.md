# Local policy audit intake

`createPolicyAuditIntake` uses the existing policy snapshot, delivery acceptance,
acknowledgement and delivery proof on the same synthetic registry file. The local
operator supplies the requester and reviewer references. The calling ingress
supplies the authenticated device fingerprint separately from the batch. Keep
this API local. Close the intake when closing or replacing the registry.

A batch identifies the organization, site, device, enrollment generation,
release version, release digest and issuer. The issuer is the published
requester actor digest, derived by existing policy review from the authenticated
issuer and subject. Delivery proof rechecks the current release and both
operator grants, the original target and the saved assignment binding.
Collection requires an existing matching acknowledgement. It does not create
acceptance or acknowledgement on behalf of a device.

Records must pass the canonical redacted audit validator. The allow case accepts
a canonical `PolicyApplied` record with `policy.org` and no reason. The deny
case requires canonical `ModuleDenied` for the released module with reason
`PolicyDenied`. Both require a null summary. Record seconds must be strictly
later than the acknowledgement's whole second and no later than the proof's
whole second. This deliberately excludes ambiguous same-second observations.
Approval-required decisions lack matching evidence on this path.

Submit contiguous batches of matching records through the existing device audit
stream. The registry retains its installation, suspension, sequence, conflict,
hash-chain and replay rules. Other audit events in that stream must use the
existing general intake to avoid sequence gaps. This API returns accepted and
duplicate counts only. No new audit category, persistent correlation record,
policy body, grant reference or raw evidence is stored by the composition.

The immutable release supplies the intended outcome. The device record supplies
an observation consistent with that outcome. The canonical record has no
embedded organization, site, generation, issuer, release version or policy
digest. Its hash commits to the audit chain. The combination cannot attest
runtime enforcement, independently prove which release caused an event, or
detect a copied valid record presented under another independently authorized
stream with a matching policy and window. A positive apply record carries no
module-level allow outcome.

An identified older release returns `stale-policy-release` before the
latest-only acceptance is checked. Proof holds an independent SQLite
`BEGIN IMMEDIATE` transaction while it reads release, receipt and assignment
state and checks operator access through the bound registry. After proof commits,
the shared audit writer takes its own `BEGIN IMMEDIATE` lock and rechecks file
identity and the same proof connection's `PRAGMA main.data_version` before
checking device ingress and collecting. The proof connection performs no writes
during proof. A change to the version rejects the entire batch as stale, even
when the commit touched unrelated rows. Retry performs a fresh proof. Replays
also require a current matching proof.

The fence covers SQLite commits to the same main database. It requires a
stable local file and SQLite's normal locking, and detects identity mismatches
using the registry object, canonical path, device and inode. Registry file
replacement, SQLite sidecar manipulation and out-of-band database modification
are outside the supported operating model. Operator grants and time are
checked during proof and may originate outside SQLite. The fence does not
track changes to those external inputs after the last proof check.

Run the synthetic suite from the repository root:

```sh
node --test integration/management/policy-audit-intake.test.mjs integration/management/policy-audit-race.test.mjs
```
