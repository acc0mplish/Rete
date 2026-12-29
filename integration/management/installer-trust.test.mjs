import assert from 'node:assert/strict'
import test from 'node:test'
import { signedBootstrap, start, syntheticKey } from './installer-trust-fixture.mjs'
import { validateInstallerBootstrap } from './installer-trust.mjs'

function fixture() {
  const device = syntheticKey()
  const issuer = syntheticKey()
  const binding = {
    organizationId: 'org', siteId: 'site', id: 'device', generation: 1,
    revision: 'a'.repeat(64), spkiSha256: device.digest,
  }
  const trusted = { ...binding, issuerSpki: issuer.spki, state: 'approved' }
  return { ...signedBootstrap(binding, issuer), binding, trusted, device, issuer }
}

test('validates public metadata only within the signed validity window', () => {
  const { source, binding, trusted, device } = fixture()
  const expiresAt = start + 600_000
  for (const now of [start, expiresAt - 1]) {
    assert.deepEqual(validateInstallerBootstrap(source, trusted, device.spki, now),
      { ...binding, issuedAt: start, expiresAt })
  }
  for (const now of [start - 1, expiresAt, NaN]) {
    assert.equal(validateInstallerBootstrap(source, trusted, device.spki, now), null)
  }
})

test('rejects independently signed values outside the current approved binding', () => {
  const { source, binding, trusted, device, issuer } = fixture()
  for (const change of [
    { organizationId: 'other-org' }, { siteId: 'other-site' }, { id: 'other-device' },
    { generation: 2 }, { revision: 'b'.repeat(64) }, { spkiSha256: 'c'.repeat(64) },
  ]) {
    const mismatched = signedBootstrap({ ...binding, ...change }, issuer)
    assert.equal(validateInstallerBootstrap(mismatched.source, trusted, device.spki, start), null)
  }
  for (const metadata of [undefined, { ...trusted, state: 'revoked' }, { ...trusted, generation: 2 }]) {
    assert.equal(validateInstallerBootstrap(source, metadata, device.spki, start), null)
  }
  assert.equal(validateInstallerBootstrap(source, trusted, syntheticKey().spki, start), null)
  assert.equal(validateInstallerBootstrap(source, trusted, syntheticKey('x25519').spki, start), null)
})

test('rejects wrong issuer, self-signing, tampering and ambiguous or extra input', () => {
  const { source, payload, binding, trusted, device } = fixture()
  const impostor = syntheticKey()
  const forged = signedBootstrap(binding, impostor)
  const selfSigned = signedBootstrap(binding, device)
  const [, signature] = JSON.parse(source)
  const tampered = [...payload]
  tampered[8]++
  for (const invalid of [
    forged.source, selfSigned.source, JSON.stringify([tampered, signature]),
    JSON.stringify([payload, signature + '=']), JSON.stringify([payload, signature, impostor.spki]),
    JSON.stringify([[...payload, 'extra'], signature]), source + '\n',
    '{"payload":null,"payload":' + JSON.stringify(payload) + ',"signature":' + JSON.stringify(signature) + '}',
  ]) {
    assert.equal(validateInstallerBootstrap(invalid, trusted, device.spki, start), null)
  }
  assert.equal(validateInstallerBootstrap(selfSigned.source, { ...trusted, issuerSpki: device.spki },
    device.spki, start), null)
  assert.equal(validateInstallerBootstrap(source, { ...trusted, issuerSpki: syntheticKey('x25519').spki },
    device.spki, start), null)
  assert.equal(validateInstallerBootstrap(source, { ...trusted, issuerSpki: impostor.spki }, device.spki, start), null)
  assert.ok(validateInstallerBootstrap(forged.source, { ...trusted, issuerSpki: impostor.spki }, device.spki, start))
})
