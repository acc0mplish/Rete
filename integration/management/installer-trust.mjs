import { createHash, createPublicKey, verify } from 'node:crypto'
import { isDeviceId, isSiteId } from './registry/validation.mjs'

const domain = 'rete-managed-bootstrap-v1'
const bindingFields = ['organizationId', 'siteId', 'id', 'generation', 'revision', 'spkiSha256']
const digest = value => typeof value === 'string' && value.length === 64 && /^[a-f0-9]+$/.test(value)

function decode(value, size) {
  if (typeof value !== 'string' || value.length !== Math.ceil(size * 4 / 3)) return null
  const bytes = Buffer.from(value, 'base64url')
  return bytes.length === size && bytes.toString('base64url') === value ? bytes : null
}

function publicKey(bytes) {
  const key = createPublicKey({ key: bytes, format: 'der', type: 'spki' })
  if (key.asymmetricKeyType !== 'ed25519' || !key.export({ format: 'der', type: 'spki' }).equals(bytes)) {
    throw new Error('Invalid Ed25519 public key')
  }
  return key
}

// The caller supplies current trust metadata from outside the package and the local device SPKI.
export function validateInstallerBootstrap(source, trusted, deviceSpki, now = Date.now()) {
  try {
    if (typeof source !== 'string' || source.length > 4096 || !Number.isSafeInteger(now) ||
        trusted?.state !== 'approved') return null
    const envelope = JSON.parse(source)
    if (!Array.isArray(envelope) || envelope.length !== 2 || JSON.stringify(envelope) !== source) return null
    const [payload, encodedSignature] = envelope
    if (!Array.isArray(payload) || payload.length !== 9 || payload[0] !== domain) return null
    const [, organizationId, siteId, id, generation, revision, spkiSha256, issuedAt, expiresAt] = payload
    if (typeof organizationId !== 'string' || !organizationId.trim() || !isSiteId(siteId) || !isDeviceId(id) ||
        !Number.isSafeInteger(generation) || generation < 1 || !digest(revision) || !digest(spkiSha256) ||
        !Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) ||
        issuedAt > now || now >= expiresAt ||
        !bindingFields.every((field, index) => Object.hasOwn(trusted, field) && trusted[field] === payload[index + 1])) {
      return null
    }

    const issuer = decode(trusted.issuerSpki, 44)
    const device = decode(deviceSpki, 44)
    const signature = decode(encodedSignature, 64)
    if (!issuer || !device || !signature || issuer.equals(device) ||
        createHash('sha256').update(device).digest('hex') !== spkiSha256) return null
    publicKey(device)
    if (!verify(null, Buffer.from(JSON.stringify(payload), 'utf8'), publicKey(issuer), signature)) return null
    return { organizationId, siteId, id, generation, revision, spkiSha256, issuedAt, expiresAt }
  } catch {
    return null
  }
}
