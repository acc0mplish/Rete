# Internal asset reconciliation

The management registry's internal `assetReconciliation` symbol reads the same
organization and lifecycle records as asset lookup. It uses the configured
administrator identity and narrows the read to the requested site. The read
runs in a transaction and adds no audit rows or other persistent state.

Supply `organizationId`, `siteId`, and the exact `assetId`. For an installation
observation, also supply `deviceId` and a positive integer `generation`. The
current registry uses the same stable ID for the planned asset and its enrolled
device. Display names and control codes carry no matching weight.

- `planned` means a visible asset exists only in the plan and no installation was supplied.
- `matched` means the supplied selectors agree with the visible active registration.
- `retired` means the selectors agree with the visible retired generation.
- `review` covers incomplete input, unknown IDs, conflicts and scope mismatches.
  It carries no record details or existence signal for another organization or site.

A match compares registry records. It grants no access and does not prove the
identity of the observation source. A new ID stays independent from an existing
asset, even after the existing asset retires. There is no automatic replacement
link or persisted reconciliation decision.

The synthetic fixtures cover repeated names and codes, exact ID matching,
scope negatives, restart, generation changes, replacement and retirement.
