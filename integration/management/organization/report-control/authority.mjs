import { isDeviceId } from '../../registry/validation.mjs'
import { digest } from '../role-withdrawal/validation.mjs'
import {
  actorFor, assignmentFor, commandFor, deny, invoke, reportState, targetFor,
} from './authority-guard.mjs'

function sameTarget(first, current) {
  return first.id === current.id && first.siteId === current.siteId &&
    first.groupId === current.groupId && first.generation === current.generation
}

function sameAssignment(first, current) {
  return sameTarget(first.target, current.target) &&
    first.registryScope === current.registryScope && first.editVersion === current.editVersion
}

function verifyActor(first, current) {
  if (first.stamp !== current.stamp) deny(403)
  if (current.now < first.now) deny(409)
}

export function createWorkspaceReportControl({ organizationId, authenticate, directory, registry, inventory, clock }) {
  if (!isDeviceId(organizationId) || typeof directory?.resolve !== 'function' ||
      typeof registry?.detail !== 'function' || typeof registry.controlReport !== 'function' ||
      [authenticate, inventory, clock].some(value => typeof value !== 'function')) deny(400)

  return function control(req, action, input) {
    const command = commandFor(action, input)
    const { deviceId, scopeRevision } = command
    const authenticateActor = () => actorFor({ req, command, organizationId, authenticate, directory, clock })

    function observe(context) {
      const target = targetFor(inventory, deviceId, context)
      const detail = invoke(() => registry.detail(context.actor, deviceId),
        status => [401, 403, 404].includes(status) ? 404 : status === 409 ? 409 : 503)
      const state = assignmentFor(detail, target)
      const revision = digest([
        scopeRevision, organizationId, context.stamp, deviceId, target.generation, target.siteId,
        target.groupId, state.registryScope, state.editVersion, state.rawRevision, state.suspended,
      ])
      return { ...state, target, revision }
    }

    function confirm(context, observed) {
      const target = targetFor(inventory, deviceId, context)
      const current = authenticateActor()
      verifyActor(context, current)
      if (!sameTarget(observed.target, target)) deny(409)
      return current.actor
    }

    function result(observed) {
      return Object.freeze({
        organizationId, deviceId, scopeRevision, generation: observed.target.generation,
        suspended: observed.suspended, revision: observed.revision,
      })
    }

    const first = authenticateActor()
    const prior = observe(first)
    const refreshed = authenticateActor()
    verifyActor(first, refreshed)
    const current = observe(refreshed)
    const actor = confirm(refreshed, current)
    if (prior.revision !== current.revision) deny(409)
    if (action === 'inspect') return result(current)

    const suspended = action === 'suspend'
    if (current.revision !== command.revision || current.suspended === suspended) deny(409)
    const write = Object.freeze({ action, revision: prior.rawRevision })
    const receipt = invoke(() => registry.controlReport(actor, deviceId, write, prior.editVersion),
      status => [400, 401, 403, 404, 409].includes(status) ? status : 503)

    // Verify the receipt against a fresh authorized read of the exact assignment.
    try {
      const committed = reportState(receipt, deviceId, prior.target.generation)
      const after = authenticateActor()
      verifyActor(refreshed, after)
      const latest = observe(after)
      confirm(after, latest)
      if (!sameAssignment(prior, latest) || latest.suspended !== suspended ||
          latest.rawRevision === prior.rawRevision || latest.suspended !== committed.suspended ||
          latest.rawRevision !== committed.rawRevision) deny(503)
      return result(latest)
    } catch (error) {
      deny([401, 403].includes(error?.status) ? error.status : 503)
    }
  }
}
