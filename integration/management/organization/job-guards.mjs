import { fail, isDeviceId, isSiteId } from '../registry/validation.mjs'
import { can } from './access.mjs'
import { commandData } from './job-session/guards.mjs'

export const authorityAge = 300_000
const actions = new Set(['session.run', 'policy.release', 'export', 'role.manage'])
const nonempty = value => typeof value === 'string' && value.length > 0
export const validTime = value => Number.isSafeInteger(value) && value > 0

export function call(callback, ...args) {
  try {
    return callback(...args)
  } catch {
    fail(503, 'organization_job_callback_failed')
  }
}

export function jobRequest(input, organizationId, now) {
  const value = commandData(input)
  if (value.organizationId !== organizationId || !isDeviceId(value.deviceId) ||
      !actions.has(value.action) || !validTime(value.dueAt) ||
      value.dueAt < now || value.dueAt - now > authorityAge) {
    fail(400, 'invalid_organization_job')
  }
  return Object.freeze({ organizationId, deviceId: value.deviceId, action: value.action, dueAt: value.dueAt })
}

export function targetSnapshot(target, request) {
  if (!target || target.id !== request.deviceId || target.organizationId !== request.organizationId ||
      !isSiteId(target.siteId) || !isDeviceId(target.groupId) ||
      !nonempty(target.generation) && !(Number.isSafeInteger(target.generation) && target.generation >= 0)) {
    fail(403, 'organization_job_target_denied')
  }
  const { id, organizationId, siteId, groupId, generation } = target
  return Object.freeze({ id, organizationId, siteId, groupId, generation })
}

export function actorSnapshot(actor, request, target, now, approving = false) {
  if (!actor || !validTime(actor.syncedAt) || actor.syncedAt > now || now - actor.syncedAt > authorityAge) {
    fail(403, 'organization_job_actor_denied')
  }
  const { organizationId, siteId, groupId } = target
  const scope = { organizationId, siteId, groupId, action: request.action }
  if (can(actor, scope, now) !== true ||
      (request.action === 'export' && !can(actor, { ...scope, action: 'device.read' }, now)) ||
      (approving && can(actor, { ...scope, action: 'request.approve' }, now) !== true)) {
    fail(403, 'organization_job_actor_denied')
  }
  const { id, issuer, subject, role, revision, scopeRevision, sessionRevision } = actor
  if (!Object.hasOwn(actor, 'sessionRevision') || !Object.hasOwn(actor, 'scopeRevision') ||
      ![issuer, subject, revision, scopeRevision, sessionRevision].every(value =>
        typeof value === 'string' && value.trim() !== '' && value.trim() !== '*')) {
    fail(403, 'organization_job_actor_denied')
  }
  return Object.freeze({ id, issuer, subject, role, revision, scopeRevision, sessionRevision })
}

export function requireMatch(saved, current) {
  if (Object.keys(saved).some(key => saved[key] !== current[key])) {
    fail(409, 'organization_job_authority_changed')
  }
}

export function requireDistinct(requester, approver) {
  if (requester.id === approver.id ||
      (requester.issuer === approver.issuer && requester.subject === approver.subject)) {
    fail(403, 'organization_job_self_approval')
  }
}
