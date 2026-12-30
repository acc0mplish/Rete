import { fail } from '../../registry/validation.mjs'
import { requireFresh, validPrincipal, validTime } from '../session.mjs'
import { readTarget } from './targets.mjs'

export function createJobAuthority(options, deviceId, clock) {
  const { organizationId, directory, liveLogin } = options
  const observations = new Map()

  function principal(ref) {
    const login = liveLogin(ref)
    if (login?.mfa !== true || login.organizationId !== organizationId || login.sessionRevision !== ref) {
      fail(401, 'organization_job_login_required')
    }
    const { issuer, subject } = login
    const actor = directory.resolve({ issuer, subject })
    const now = clock()
    if (!validTime(now) || !validPrincipal(actor, organizationId, now) ||
        actor.issuer !== issuer || actor.subject !== subject || actor.role !== 'admin' ||
        actor.source !== 'oidc') fail(403, 'organization_job_actor_denied')
    requireFresh(actor, now)
    return Object.freeze({
      organizationId, issuer, subject, mfa: true, enabled: true,
      id: actor.id, role: actor.role, label: actor.label, source: actor.source,
      revision: actor.revision, syncedAt: actor.syncedAt,
      permissions: Object.freeze([...actor.permissions]),
      sites: Object.freeze([...actor.sites]),
      groups: Object.freeze([...actor.groups]),
    })
  }

  function actorScope(actor) {
    return JSON.stringify([actor.id, actor.issuer, actor.subject, actor.revision,
      actor.permissions, actor.sites, actor.groups])
  }

  function observe(ref) {
    const actor = principal(ref)
    const scope = actorScope(actor)
    const { target, revision } = readTarget(options, actor, deviceId)
    const latest = principal(ref)
    if (scope !== actorScope(latest)) fail(409, 'organization_job_authority_changed')
    const scopeRevision = JSON.stringify([scope, revision, target])
    return { actor: { ...latest, scopeRevision, sessionRevision: ref }, target }
  }

  return {
    resolveActor(ref) {
      const current = observe(ref)
      observations.set(ref, current)
      return current.actor
    },
    resolveTarget() {
      let target
      for (const [ref, prior] of observations) {
        const current = observe(ref)
        if (prior.actor.scopeRevision !== current.actor.scopeRevision ||
            (target && JSON.stringify(target) !== JSON.stringify(current.target))) {
          fail(409, 'organization_job_authority_changed')
        }
        target = current.target
      }
      for (const [ref, prior] of observations) {
        if (actorScope(prior.actor) !== actorScope(principal(ref))) {
          fail(409, 'organization_job_authority_changed')
        }
      }
      observations.clear()
      return target
    },
    reset() {
      observations.clear()
    },
  }
}
