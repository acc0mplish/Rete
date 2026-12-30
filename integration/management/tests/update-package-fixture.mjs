import { createPrivateKey, sign } from 'node:crypto'
import { updateArtifactMessage, updateArtifactPolicy } from '../registry/update-artifact.mjs'

// Public RFC 8032 test seed for local fixture signing only.
const fixtureKey = createPrivateKey({
  key: Buffer.from('302e020100300506032b657004220420' +
    '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'hex'),
  format: 'der',
  type: 'pkcs8',
})

export function signedUpdatePackage(target, bytes = Buffer.from('rete synthetic update fixture v2\n')) {
  const context = { ...updateArtifactPolicy(target) }
  const signature = sign(null, updateArtifactMessage(context, bytes), fixtureKey)
  return { bytes, context, signature }
}

export function updatePreflightFixture(confirmation, checkedAt) {
  return {
    attemptId: confirmation.id,
    checkedAt,
    targets: confirmation.targets.map(target => ({
      id: target.id, generation: target.generation, busy: false,
      artifact: signedUpdatePackage(target),
    })),
  }
}
