import { policyObservationEligible } from './policy-filter.mjs'
import { fail } from './validation.mjs'

export function createPreviewTargets({ db, findPreviewTargets, inScope, assignments, checkActiveBinding, outages }) {
  let findOutage

  return function readPreviewTargets(ids, access, includeObservation) {
    const scoped = findPreviewTargets.all(JSON.stringify(ids))
      .filter(saved => inScope(saved, access.allowed))
    if (scoped.length !== ids.length) fail(404, 'not-found')

    for (const saved of scoped) checkActiveBinding(saved)

    const metadata = assignments.projectScoped(scoped.map(saved => saved.id), true)
    const asOf = includeObservation ? new Date().toISOString() : null
    const siteOutages = new Map()
    if (asOf !== null) {
      findOutage ??= db.prepare('SELECT active FROM site_review_outage WHERE site = ?')
      for (const { site } of scoped) {
        if (siteOutages.has(site)) continue
        const active = findOutage.get(site)?.active
        if (active !== 0 && active !== 1) fail(503, 'unavailable')
        siteOutages.set(site, active === 1)
      }
    }

    return new Map(scoped.map(saved => {
      const { group, editVersion } = metadata.get(saved.id)
      return [saved.id, {
        generation: saved.generation,
        groupId: group?.id ?? null,
        editVersion,
        observationEligible: asOf !== null && !siteOutages.get(saved.site) &&
          policyObservationEligible(saved, asOf, outages),
      }]
    }))
  }
}
