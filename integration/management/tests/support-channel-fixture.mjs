import { createSupportPreviewAccess, createSyntheticSupportPreview } from '../registry/support-preview.mjs'

const identity = { organizationId: 'synthetic', generation: 1 }
export const operator = { ...identity, kind: 'operator', id: 'owner', siteIds: new Set(['west']) }
export const host = { ...identity, kind: 'host', id: 'host' }
export const labels = ['direct', 'relay']

export function channelFixture(db, time = { elapsed: 0 }) {
  time.wall ??= () => 1000 + time.elapsed
  time.tick ??= () => time.elapsed
  const { preview, store } = createSyntheticSupportPreview({
    db, ...identity, now: time.wall, monotonicNow: time.tick,
    sessions: labels.map(transport => ({
      id: transport, siteId: 'west', transport, operatorId: operator.id, hostId: host.id, userId: 'user',
      grant: { id: 'grant', expiresAt: 90_000, operations: ['input', 'transfer'] },
    })),
  })

  const scope = () => ({
    admin: true, revision: 'fixture', configured: { id: operator.id, sites: ['west'] },
    allowed: operator.siteIds,
  })
  const access = createSupportPreviewAccess(id => id === identity.organizationId ? preview : undefined,
    identity.organizationId, scope)(operator)

  function approval(id, operation, decision, parameters = {}) {
    const action = { hostId: host.id, userId: 'user', operation, parameters }
    const proof = store.requestConsent(operator, id, action)
    if (decision) store.decideConsent(host, id, proof.id, action, decision)
    return proof.id
  }

  return {
    store, time, approval,
    stop(id) {
      const target = access.preview.list(access).find(row => row.id === id)
      access.preview.stop(access, target)
      return store.operatorTermination(operator, id).stopId
    },
    projections: id => [store.hostTermination(host, id), store.operatorTermination(operator, id)],
  }
}
