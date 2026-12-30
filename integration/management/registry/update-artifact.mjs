import { createHash, createPublicKey, verify } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

// RFC 8032 test vector 1 public key, trusted only by this synthetic policy.
const publicKeyHex = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'
const trustedKey = createPublicKey({
  key: Buffer.from('302a300506032b6570032100' + publicKeyHex, 'hex'),
  format: 'der',
  type: 'spki',
})

const policy = Object.freeze({
  signature: 'synthetic-signature-reference',
  checksum: '4abe009c6e016952622c679d444c0395f169903951871760dbbb57a71a42cc78',
  product: 'synthetic-product',
  brand: 'synthetic-brand',
  channel: 'synthetic',
  platform: 'linux',
  architecture: 'x64',
  profile: 'synthetic-update-profile',
  version: 'synthetic-version-2',
  build: 'synthetic-build-2',
})

export function updateArtifactPolicy(target) {
  if (target.target !== 'synthetic-linux-x64' || target.signature !== policy.signature ||
      target.profile !== policy.profile || target.version !== policy.version) return null
  return policy
}

export function updateArtifactPin(target) {
  const expected = updateArtifactPolicy(target)
  return expected && { ...expected, publicKeyHex }
}

export function updateArtifactMessage(context, bytes) {
  return Buffer.from(JSON.stringify([
    'rete-synthetic-update-v1',
    Object.keys(policy).map(key => [key, context[key]]),
    bytes.toString('base64'),
  ]))
}

export function matchesVerifiedUpdateArtifact(target, artifact) {
  const expected = updateArtifactPolicy(target)
  if (!expected || !artifact) return false
  const { bytes, context, signature } = artifact
  if (!Buffer.isBuffer(bytes) || !Buffer.isBuffer(signature) || signature.length !== 64 ||
      !isDeepStrictEqual(context, expected)) return false
  const packageBytes = Buffer.from(bytes)
  return createHash('sha256').update(packageBytes).digest('hex') === expected.checksum &&
    verify(null, updateArtifactMessage(expected, packageBytes), trustedKey, signature)
}
