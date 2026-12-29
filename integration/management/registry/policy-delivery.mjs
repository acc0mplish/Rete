import { DatabaseSync } from 'node:sqlite'
import { createPolicyRelease } from './policy-release.mjs'
import { policyTransaction } from './policy-receipts.mjs'
import { isDigest, positive, stale } from './policy-review.mjs'
import { createDeliveryProof } from './policy-delivery-proof.mjs'
import { createDeliveryStore } from './policy-delivery-store.mjs'
import { fail, isDeviceId } from './validation.mjs'

export function createPolicyDelivery({ path, registry, organizationId, resolveGrant, clock = Date.now }) {
  const options = { path, registry, organizationId, resolveGrant, clock }
  const release = createPolicyRelease(options)
  let db
  try {
    db = new DatabaseSync(path)
    const prove = createDeliveryProof({ ...options, db })
    const store = createDeliveryStore(db)

    function execute(requesterRef, reviewerRef, deviceId, generation, version, operation) {
      if (!isDeviceId(deviceId) || !positive(generation) || !positive(version)) {
        fail(400, 'invalid-policy-delivery')
      }
      const snapshot = release.snapshot(requesterRef, version)
      if (!snapshot) fail(404, 'policy-release-not-found')

      // snapshot owns a separate transaction. Recheck its immutable identity and the head under our writer lock.
      return policyTransaction(db, () => {
        const key = [organizationId, deviceId]
        const previous = store.acceptance(...key)
        if (previous && (generation < previous.generation || version < previous.version)) stale()
        const saved = previous?.version === version ? previous : null
        if (saved && (generation !== saved.generation || snapshot.digest !== saved.digest)) stale()
        const { scope, target, at } = prove(snapshot, requesterRef, reviewerRef, deviceId, generation, version, saved)
        if (previous && at < previous.acceptedAt) stale()
        const identity = { organizationId, deviceId, generation, version, digest: snapshot.digest }
        const receipt = store.acknowledgement(...key, version)
        if (receipt && (!saved || receipt.generation !== generation || receipt.digest !== snapshot.digest ||
            !positive(receipt.acknowledgedAt) || receipt.acknowledgedAt < saved.acceptedAt ||
            receipt.acknowledgedAt > at)) stale()
        return operation({ key, snapshot, saved, target, scope, at, identity, receipt })
      })
    }

    function evidence(identity, acceptedAt, receipt) {
      return { ...identity, acceptedAt, acknowledgedAt: receipt?.acknowledgedAt ?? null }
    }

    return {
      close() {
        try {
          db.close()
        } finally {
          release.close()
        }
      },
      deliver(requesterRef, reviewerRef, deviceId, generation, version) {
        return execute(requesterRef, reviewerRef, deviceId, generation, version, context => {
          const { key, snapshot, saved, target, scope, at, identity, receipt } = context
          if (!saved) store.accept(...key, generation, version, identity.digest, scope, at)
          return {
            ...evidence(identity, saved?.acceptedAt ?? at, receipt),
            module: snapshot.manifest.draft.module,
            decision: target.proposed,
            expiresAt: snapshot.manifest.expiresAt,
          }
        })
      },
      outstanding(requesterRef, reviewerRef, deviceId, generation, version) {
        return execute(requesterRef, reviewerRef, deviceId, generation, version, ({ saved, identity, receipt }) =>
          saved && !receipt ? evidence(identity, saved.acceptedAt, null) : null)
      },
      acknowledge(requesterRef, reviewerRef, deviceId, generation, version, digest) {
        if (!isDigest(digest)) fail(400, 'invalid-policy-delivery')
        return execute(requesterRef, reviewerRef, deviceId, generation, version, context => {
          const { key, saved, at, identity, receipt } = context
          if (!saved || identity.digest !== digest) stale()
          if (!receipt) store.acknowledge(...key, generation, version, digest, at)
          return evidence(identity, saved.acceptedAt, receipt ?? { acknowledgedAt: at })
        })
      },
    }
  } catch (error) {
    db?.close()
    release.close()
    throw error
  }
}
