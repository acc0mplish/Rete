import { createHash, generateKeyPairSync, sign } from 'node:crypto'

export const start = Date.UTC(2026, 0, 1)

export function syntheticKey(type = 'ed25519') {
  const { publicKey, privateKey } = generateKeyPairSync(type)
  const bytes = publicKey.export({ format: 'der', type: 'spki' })
  return {
    spki: bytes.toString('base64url'),
    digest: createHash('sha256').update(bytes).digest('hex'),
    sign(payload) {
      return sign(null, Buffer.from(JSON.stringify(payload), 'utf8'), privateKey).toString('base64url')
    },
  }
}

export function signedBootstrap(binding, issuer) {
  const { organizationId, siteId, id, generation, revision, spkiSha256 } = binding
  const payload = ['rete-managed-bootstrap-v1', organizationId, siteId, id, generation, revision,
    spkiSha256, start, start + 600_000]
  return {
    payload,
    source: JSON.stringify([payload, issuer.sign(payload)]),
  }
}
