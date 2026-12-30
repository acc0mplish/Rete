# Synthetic managed registration

Wire the callbacks from `createManagedRegistration` into
`createManagedEnrollment`. Use a current enrollment registry for review and
code status. Supply an independent candidate record with organization, site,
device ID, generation, approval revision, SPKI digest, and device configuration.
The installation fingerprint represents the certificate thumbprint and differs
from the enrollment SPKI digest.

The trusted config writer receives one device and its checked binding. Apply
the device through normal `createRegistry` configuration while preserving other
devices. Retain the binding metadata alongside the applied config and read it
with the real active installation row. Callbacks are synchronous. A repeated
request with current evidence and the same active binding requires no config
write. The installation registry enforces generation and certificate reuse rules.

Review withdrawal blocks registration writes and authoritative registration reads.
The trusted config owner must also remove the retired device from the installation
config to revoke its report credential. Restart recovery reads the stored first
report receipt using `resumeManagedEnrollment`. Synthetic tests reopen registry
databases and reconstruct the adapter with retained config and enrollment intent.

For consumed attempts pending installation or first report, use
`updateRegistrationFollowup` with the current exception revision on the enrollment
registry. The existing API records the operator, installation reason, and ready
retry state. Once the first receipt is confirmed, the owner can clear the item
using its current exception revision. For this flow, start with
`createRegistrationAttempt(options)` from `managed-registration-queue.mjs`
using trusted synchronous registration and report readers. Pass the original
`run()` or `reconcile()` result to
`updateRegistrationFollowup(registry, operator, id, revision, result)`.
Both pending and completed evidence are process-local. Keep the adapter's
original readRegistration function. The queue checks the approved candidate,
generation, fingerprint and consumed issuance again before either change.
A delayed first report requires a fresh null receipt and initial report readiness
for the active binding. If the registry is unavailable, retry the lookup after recovery.
Missing candidates cannot open a follow-up. Copies, superseded results, raw
enrollment results and another device's results cannot change a follow-up.
Clearing re-reads approval,
consumption, active binding and the device's persisted first receipt.
Retry uses the guarded registration
callback and the existing attempt's reconciliation. Codes and private keys stay
in memory. Applied config and intent contain public binding metadata only.

Run from the repository root with a Node version that supports `node:sqlite`
and mock Date timers.

```sh
node --test integration/management/managed-registration.test.mjs integration/management/managed-registration-restart.test.mjs
```

Supply a synchronous `readBootstrap(id)` returning `{ source, trust, deviceSpki }`
from trusted storage, independent of request fields. Direct retries require a
fresh signature check and the exact signed time window. Follow-up can open
an empty slot and clear only the caller's installation exception after confirmed
receipt.
