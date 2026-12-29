import { DatabaseSync } from 'node:sqlite'
import { createOrganizationGuard } from './binding-integrity.mjs'
import { createPolicyReceipts, policyTransaction } from './policy-receipts.mjs'
import {
  checkRestoration, checkWindow, createPolicyReview, digest, isDigest, positive, releaseInput, stale,
} from './policy-review.mjs'
import { fail, isDeviceId } from './validation.mjs'

// Local controller. The registry must already be open on the same synthetic file.
export function createPolicyRelease({ path, registry, organizationId, resolveGrant, clock = Date.now }) {
  if (!isDeviceId(organizationId)) fail(400, 'invalid-policy-release')
  const db = new DatabaseSync(path)
  try {
    const checkOrganization = createOrganizationGuard(db, organizationId)
    checkOrganization()
    const review = createPolicyReview({ db, registry, organizationId, resolveGrant })
    const receipts = createPolicyReceipts(db)
    const execute = operation => policyTransaction(db, () => {
      checkOrganization()
      return operation()
    })

    function now() {
      const time = clock()
      if (!positive(time)) fail(503, 'policy-release-unavailable')
      return time
    }

    function current(manifest) {
      if (manifest.organizationId !== organizationId || manifest.version <= receipts.latest()) stale()
      const restored = manifest.restoreFrom === null ? null : receipts.snapshot(manifest.restoreFrom)
      if (restored && restored.manifest.organizationId !== organizationId) stale()
      checkRestoration(manifest, restored?.manifest)
    }

    function pending(key) {
      if (!isDigest(key)) fail(400, 'invalid-policy-release')
      const saved = receipts.request(key)
      if (!saved) fail(404, 'policy-release-not-found')
      current(saved.manifest)
      return saved
    }

    function liveTargets(manifest, proof) {
      if (digest(review.targets(proof, manifest.draft)) !== digest(manifest.targets)) stale()
    }

    function requester(saved, reference, time) {
      const proof = review.prove(reference, time)
      if (proof.actor !== saved.manifest.requester || proof.binding !== saved.binding) stale()
      return proof
    }

    function independent(proof, manifest) {
      if (proof.actor === manifest.requester) fail(403, 'independent-policy-review-required')
    }

    return {
      close: () => db.close(),
      request(reference, input) {
        return execute(() => {
          const requestedAt = now()
          const release = releaseInput(input, requestedAt)
          const proof = review.prove(reference, requestedAt)
          const manifest = {
            ...release, organizationId, requestedAt, requester: proof.actor,
            targets: review.targets(proof, release.draft),
          }
          current(manifest)
          const key = digest(manifest)
          if (receipts.request(key)) stale()
          receipts.saveRequest(key, manifest, proof.binding)
          return { digest: key, manifest }
        })
      },
      approve(key, requesterReference, reviewerReference) {
        return execute(() => {
          const saved = pending(key)
          const { manifest } = saved
          const time = now()
          checkWindow(manifest, time)
          const owner = requester(saved, requesterReference, time)
          const reviewer = review.prove(reviewerReference, time)
          independent(reviewer, manifest)
          if (receipts.approval(key)) stale()
          liveTargets(manifest, owner)
          liveTargets(manifest, reviewer)
          receipts.saveApproval(key, reviewer, time)
          return { digest: key, approvedAt: time }
        })
      },
      publish(key, requesterReference, reviewerReference) {
        return execute(() => {
          const saved = pending(key)
          const { manifest } = saved
          const approval = receipts.approval(key)
          const start = now()
          checkWindow(manifest, start, true)
          if (!approval || approval.at < manifest.requestedAt || approval.at > start) stale()
          const owner = requester(saved, requesterReference, start)
          const reviewer = review.prove(reviewerReference, start)
          independent(reviewer, manifest)
          if (reviewer.actor !== approval.reviewer || reviewer.binding !== approval.binding) stale()
          liveTargets(manifest, owner)
          liveTargets(manifest, reviewer)

          const ownerAtCommit = requester(saved, requesterReference, now())
          const reviewerAtCommit = review.prove(reviewerReference, now())
          const publishedAt = now()
          checkWindow(manifest, publishedAt, true)
          if (reviewerAtCommit.binding !== approval.binding || publishedAt < start ||
              publishedAt >= Math.min(ownerAtCommit.expiresAt, reviewerAtCommit.expiresAt)) stale()
          return receipts.publish(key, manifest, reviewer.actor, publishedAt)
        })
      },
      snapshot(reference, version) {
        if (!positive(version)) fail(400, 'invalid-policy-release')
        return execute(() => {
          review.prove(reference, now())
          const saved = receipts.snapshot(version)
          if (saved && saved.manifest.organizationId !== organizationId) stale()
          return saved
        })
      },
    }
  } catch (error) {
    db.close()
    throw error
  }
}
