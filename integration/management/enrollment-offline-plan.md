# PRD-512 / #57 first-install enrollment preflight

## Before distribution

1. Inspect the final installer and initial MDM payload, including embedded
   archives, configuration, scripts and install arguments. Check the package
   contains only the signed public bootstrap for its assigned device. Keep
   shared enrollment secrets, one-time codes, session credentials and private
   keys out of installers, manifests and diagnostics. Record package digest,
   review result and assigned device, with no credential material.
2. Compare the bootstrap's organization, site, device ID, generation, review
   revision and device SPKI digest against current approval. Pin the issuer
   through the independently authenticated management channel. Read the device
   SPKI from its local key provider. Check trusted clock, bootstrap validity
   window and policy freshness. Stop distribution if any check fails or the
   independent record is unavailable.
3. Stage first install with registration absent. Validate bootstrap locally,
   then use the standard proof and one-time enrollment endpoints when management
   connectivity is available. Issue the code only after the current review and
   device proof are confirmed. Keep the code in the enrollment exchange. Use
   local installer or managed provisioning for actions needed before
   registration. Remote commands require an already registered target.
4. Verify code consumption through the registry. Confirm active enrollment
   independently against organization, site, device, generation, review
   revision and key digest. Confirm the first persisted report receipt for
   that installation. A delivery acknowledgement cannot establish either
   registration or report receipt.

## Hold and recover

- Issuer rotation requires a new independently pinned issuer and new signed
  bootstrap. For device-key loss or rotation, stop rollout for the old key,
  revoke its approval and obtain approval for the replacement public key.
  Rebuild the bootstrap for the current review revision and generation. Stop
  when the installed identity differs from the approved identity.
- On expiration or missing trust, hold enrollment. Re-establish current
  policy and proof before authorizing another issuance. On a lost check
  response, read the authoritative outcome before any operator action.
  Replayed codes must be denied. A lost issuance response requires operator
  review of the existing issuance and its expiry before a fresh attempt.
- Record issue, consumption, binding and first receipt outcomes using counts,
  timestamps and fixed status labels. Keep request bodies, codes and key
  material out of output. For offline staging, enforcement depends on the
  last current trust record available to the installer.

## Evidence boundary

The synthetic fixtures exercise the existing signed JSON bootstrap, registry
review and proof, in-process development handlers, temporary SQLite stores,
and first receipt. They inspect the synthetic bootstrap envelope and check
that the subsequently issued code is absent. Inspecting an actual installer
or MDM payload and observing first install on a field device are separate
pre-distribution checks. This fixture does not establish production
provisioning, restart recovery, or deployment readiness.
