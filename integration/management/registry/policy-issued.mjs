import { randomUUID } from 'node:crypto'
import { createPolicyDelivery } from './policy-delivery.mjs'
import { createPolicyRelease } from './policy-release.mjs'
import { policyApply, policySource, positive, stale } from './policy-review.mjs'
import { fail } from './validation.mjs'

const invalid = () => fail(400, 'invalid-policy-issued')
const flowLimit = 1024

export function requireIssuedFields(value, fields) {
  if (!value || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).length !== fields.length ||
      !fields.every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, 'value'))) invalid()
}

export function createPolicyIssued({ path, registry, organizationId, resolveLogin, clock = Date.now }) {
  if (typeof resolveLogin !== 'function') throw new TypeError('Expected a live login resolver')
  const options = { path, registry, organizationId, resolveGrant: resolveLogin, clock }
  const release = createPolicyRelease(options)
  let delivery
  try {
    delivery = createPolicyDelivery(options)
  } catch (error) {
    release.close()
    throw error
  }
  const flows = new Map()

  function lookup(id) {
    const flow = flows.get(id)
    if (!flow) fail(404, 'policy-release-not-found')
    return flow
  }

  function owned(reference, id) {
    const flow = lookup(id)
    if (reference !== flow.requester) fail(403, 'invalid-policy-proof')
    return flow
  }

  function deliveryScope(reference, id, deviceId) {
    const flow = owned(reference, id)
    if (!flow.targets) stale()
    const target = flow.targets.find(target => target.id === deviceId)
    if (!target) stale()
    return [reference, flow.reviewer, target.id, target.generation, flow.version]
  }

  return {
    close() {
      flows.clear()
      try {
        delivery.close()
      } finally {
        release.close()
      }
    },
    request(reference, input) {
      requireIssuedFields(input, ['version', 'notBefore', 'expiresAt', 'restoreFrom', 'draft'])
      const now = clock()
      if (!positive(now)) fail(503, 'policy-release-unavailable')
      for (const [id, flow] of flows) {
        if (flow.expiresAt <= now) flows.delete(id)
      }
      if (flows.size >= flowLimit) fail(503, 'policy-release-unavailable')
      const flowId = randomUUID()
      const { digest, manifest } = release.request(reference, { ...input, source: policySource, apply: policyApply })
      flows.set(flowId, {
        requester: reference, digest, version: manifest.version, expiresAt: manifest.expiresAt,
        reviewer: null, targets: null,
      })
      return { flowId, digest, manifest }
    },
    approve(reference, id) {
      const flow = lookup(id)
      const result = release.approve(flow.digest, flow.requester, reference)
      flow.reviewer = reference
      return { flowId: id, ...result }
    },
    publish(reference, id) {
      const flow = owned(reference, id)
      if (flow.reviewer === null) stale()
      const result = release.publish(flow.digest, reference, flow.reviewer)
      flow.targets = result.manifest.targets.map(({ id, generation }) => ({ id, generation }))
      return { flowId: id, ...result }
    },
    deliver(reference, id, deviceId) {
      return delivery.deliver(...deliveryScope(reference, id, deviceId))
    },
    acknowledge(reference, id, deviceId, digest) {
      return delivery.acknowledge(...deliveryScope(reference, id, deviceId), digest)
    },
  }
}
