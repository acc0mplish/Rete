# Local policy delivery (PRD-533)

Open the real synthetic registry first. Pass its SQLite path, registry,
organization ID, synchronous live grant resolver and optional clock to
`createPolicyDelivery({ path, registry, organizationId, resolveGrant, clock })`.
Use the same trusted configuration as the release controller. Close delivery
before closing the registry. Delivery opens its own release reader and uses
`createPolicyRelease.snapshot` to read the published version. Its write
transaction checks that the snapshot digest still belongs to the organization
head and that the release window is open.

All methods take `(requesterRef, reviewerRef, deviceId, generation, version)`.
Both grants must currently resolve to the original publication actors with
configured administrator membership. Fresh logins for those actors can be
used. The receiver arguments identify a synthetic local target. Current
installation, site, group and assignment must match that target's published
scope. The returned policy contains only that target's decision and module.

- `deliver` records local acceptance and returns the scoped envelope. Repeating
  it for the same live release returns the original acceptance time. Acceptance
  persists per organization and device. Version must increase for a new
  acceptance, and generation cannot decrease.
- `outstanding` returns accepted evidence with no receipt for the current
  eligible version, or null if none is outstanding. An obsolete version fails
  even if its acceptance was still awaiting acknowledgement when superseded.
- `acknowledge` takes the returned digest as its final argument. It records a
  separate receipt for an existing matching acceptance. Repeating it returns
  the original receipt time. The receipt establishes acknowledgement only.
  Application remains unknown.

First acceptance checks the published edit token. Registry restart rotates
that token, so first acceptance of a release published before restart requires
a fresh higher publication. Already accepted deliveries use the persisted
assignment identity and revision to recheck scope after restart. A restored
policy uses a new higher release version and supersedes old outstanding
delivery even when it repeats historical settings.

This interface is local synthetic infrastructure. The registry path, grant
resolver and SQLite schema are trusted. No transport, signing, operational
distribution or application reporting is included.

Run from the repository root using Node with `node:sqlite`.

```sh
node --test integration/management/policy-delivery.test.mjs integration/management/policy-delivery-restart.test.mjs
node --test integration/management/policy-release.test.mjs integration/management/policy-restore.test.mjs
```
