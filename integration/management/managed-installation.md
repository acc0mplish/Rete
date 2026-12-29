# Managed installation bootstrap

PRD-457 covers offline validation of signed public bootstrap data before the existing enrollment flow. The local validator returns the verified public fields or `null`.

## Package and MDM handoff

1. Obtain the organization's current approval for the target site, device ID, Ed25519 device SPKI SHA-256, enrollment generation, and enrollment review revision. Export these public values as a trusted record with `state: "approved"` and the organization's pinned issuer SPKI in unpadded base64url of DER. Provision this record through a separately authenticated administrative or MDM policy channel. Protect it from package writes and rollback. Source the device SPKI from the target's local key provider.
2. Package the public bootstrap as the compact UTF-8 JSON array `[payload, signature]`. The payload array is `["rete-managed-bootstrap-v1", organizationId, siteId, id, generation, revision, spkiSha256, issuedAt, expiresAt]`. Times are integer Unix milliseconds. Sign the UTF-8 bytes of `JSON.stringify(payload)` with the organization issuer's Ed25519 signing key and encode the signature as unpadded base64url. Serialize the envelope with `JSON.stringify` and preserve those bytes in transit. Keep issuer and device private keys, credentials, and enrollment codes out of the package.
3. Supply the package JSON, the independent trusted record, and the local device SPKI (unpadded base64url DER) to `validateInstallerBootstrap`. Stop on `null` or when the policy channel cannot establish a current record. Validation requires `issuedAt <= now < expiresAt`. Use the management policy's approved clock and trust freshness controls.
4. After validation, use the existing enrollment proof and single-use check for the verified organization, site, device and review revision. Keep the short-lived code in the enrollment exchange. Treat a consumed code as proof of consumption. Installation registration and first-report acceptance require a separately authorized device binding for the validated generation.
5. On revocation, remove the applicable approval from the trusted record or mark it revoked and invalidate outstanding enrollment through the existing review path. For re-enrollment, provision a new approved key, current review revision and new generation. Replace the external issuer pin through the trusted channel during issuer rotation and distribute a newly signed bootstrap.

## Local evidence and deployment gates

The synthetic tests exercise signature and binding failures, expiration, current approval, issuer replacement, device-key rotation, existing code replay protection, enrollment metadata, and first-report acceptance after independent synthetic registration. The offline check has no persistence. A public bootstrap can validate repeatedly against the same current approval, while the registry owns single-use code consumption.

Real installer and MDM integration, organization policy delivery and rollback protection, clock and revocation freshness, credential provisioning, and real first-report transport require operational validation. An offline client can only enforce revocations present in its trusted record. Issue #57 remains open.
