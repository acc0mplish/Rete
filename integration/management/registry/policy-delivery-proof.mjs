import { createActiveBindingGuard, createOrganizationGuard } from './binding-integrity.mjs'
import { checkWindow, createPolicyReview, digest, positive, stale } from './policy-review.mjs'
import { fail } from './validation.mjs'

export function createDeliveryProof({ db, registry, organizationId, resolveGrant, clock }) {
  const organization = createOrganizationGuard(db, organizationId)
  const active = createActiveBindingGuard(db, organizationId)
  const review = createPolicyReview({ db, registry, organizationId, resolveGrant })
  const assignment = db.prepare(`
    SELECT a.binding, a.version, i.fingerprint
    FROM main.assignment AS a JOIN main.installation AS i USING (id, generation)
    WHERE a.id = ? AND a.generation = ? AND a.site = ? AND i.active = 1
  `)
  const head = db.prepare(`
    SELECT version, digest FROM main.policy_release_snapshot ORDER BY version DESC LIMIT 1
  `)

  function now() {
    const time = clock()
    if (!positive(time)) fail(503, 'policy-delivery-unavailable')
    return time
  }

  function prove(snapshot, requesterRef, reviewerRef, deviceId, generation, version, saved) {
    organization()
    const latest = head.get()
    const { manifest, audit } = snapshot
    const start = now()
    if (latest?.version !== version || latest.digest !== snapshot.digest ||
        manifest.organizationId !== organizationId || manifest.version !== version ||
        !positive(audit.at) || audit.at < manifest.notBefore || audit.at > start) stale()
    checkWindow(manifest, start, true)

    const requester = review.prove(requesterRef, start)
    const reviewer = review.prove(reviewerRef, start)
    if (requester.actor !== manifest.requester || reviewer.actor !== audit.reviewer) {
      fail(403, 'invalid-policy-proof')
    }
    const target = manifest.targets.find(({ id }) => id === deviceId)
    if (!target || target.generation !== generation) stale()
    const row = assignment.get(deviceId, generation, target.siteId)
    if (!row) stale()
    active(row)
    const scope = digest([row.binding, row.version, row.fingerprint])

    const edit = manifest.draft.targets.find(({ id }) => id === deviceId)
    for (const proof of [requester, reviewer]) {
      const detail = registry.detail(proof.member, deviceId)
      const { site, group, editVersion } = detail.device
      if (detail.scopeRevision !== proof.revision || site.id !== target.siteId ||
          (group?.id ?? null) !== target.groupId ||
          (saved ? saved.scope !== scope : edit?.editVersion !== editVersion)) stale()
    }

    const requesterAtCommit = review.prove(requesterRef, now())
    const reviewerAtCommit = review.prove(reviewerRef, now())
    const at = now()
    checkWindow(manifest, at, true)
    if (at < start || requester.binding !== requesterAtCommit.binding ||
        reviewer.binding !== reviewerAtCommit.binding ||
        at >= Math.min(requesterAtCommit.expiresAt, reviewerAtCommit.expiresAt)) stale()
    return { scope, target, at }
  }

  return prove
}
