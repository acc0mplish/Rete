import { types } from 'node:util'
import { fail, isDeviceId, isSiteId } from '../../registry/validation.mjs'
import { can } from '../access.mjs'
import { digest, record } from '../role-withdrawal/validation.mjs'
import { nonempty, validPrincipal, validTime } from '../session.mjs'

const permissions = ['device.read', 'report.manage']
const loginFields = ['organizationId', 'issuer', 'subject', 'sessionRevision', 'mfa']

export function deny(status) {
  fail(status, 'report-control-denied')
}

function hex(value, length) {
  return typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value)
}

function snapshot(value, fields, status) {
  try {
    return Object.freeze(record(value, fields, status))
  } catch {
    deny(status)
  }
}

export function commandFor(action, input) {
  if (!['inspect', 'suspend', 'resume'].includes(action)) deny(400)
  const fields = ['organizationId', 'deviceId', 'scopeRevision']
  if (action !== 'inspect') fields.push('revision')
  const command = snapshot(input, fields, 400)
  if (!isDeviceId(command.organizationId) || !isDeviceId(command.deviceId) ||
      !hex(command.scopeRevision, 32) ||
      (action !== 'inspect' && !hex(command.revision, 64))) deny(400)
  return command
}

export function invoke(operation, statusFor = () => 503) {
  try {
    const value = operation()
    if (types.isPromise(value)) {
      Promise.prototype.then.call(value, undefined, () => {})
      throw new Error()
    }
    return value
  } catch (error) {
    deny(statusFor(error?.status))
  }
}

export function actorFor({ req, command, organizationId, authenticate, directory, clock }) {
  if (req?.socket?.encrypted !== true) deny(401)
  const signed = invoke(() => authenticate(req))
  if (signed == null) deny(401)
  const login = snapshot(signed, loginFields, 403)
  const { issuer, subject, sessionRevision } = login
  if (login.organizationId !== organizationId || command.organizationId !== organizationId ||
      login.mfa !== true || ![issuer, subject, sessionRevision].every(nonempty) ||
      sessionRevision !== command.scopeRevision) deny(403)

  const principal = invoke(() => directory.resolve({ issuer, subject }),
    status => [403, 409].includes(status) ? status : 503)
  const now = invoke(clock)
  if (!validTime(now)) deny(503)
  if (!validPrincipal(principal, organizationId, now) || principal.issuer !== issuer ||
      principal.subject !== subject || principal.role !== 'admin' || principal.source !== 'oidc' ||
      (principal.mfa !== undefined && principal.mfa !== true) ||
      !permissions.every(permission => principal.permissions.includes(permission))) deny(403)
  if (now - principal.syncedAt > 300_000) deny(409)

  const actor = Object.freeze({
    ...principal, mfa: true, sessionRevision,
    permissions: Object.freeze([...principal.permissions]),
    sites: Object.freeze([...principal.sites]),
    groups: Object.freeze([...principal.groups]),
  })
  const stamp = digest([
    actor.id, issuer, subject, actor.role, actor.source, actor.mfa, actor.revision,
    actor.syncedAt, [...actor.permissions].sort(), [...actor.sites].sort(), [...actor.groups].sort(),
  ])
  return { actor, stamp, now }
}

function positiveGeneration(value) {
  return Number.isSafeInteger(value) && value > 0
}

export function targetFor(inventory, id, { actor, now }) {
  const target = invoke(() => {
    const rows = inventory()
    if (!Array.isArray(rows)) throw new Error()
    const ids = new Set()
    const groupSites = new Map()
    let target
    for (const { id: rowId, siteId, groupId, generation } of rows) {
      if (!isDeviceId(rowId) || !isSiteId(siteId) || !isDeviceId(groupId) ||
          !positiveGeneration(generation) || ids.has(rowId) ||
          (groupSites.has(groupId) && groupSites.get(groupId) !== siteId)) throw new Error()
      ids.add(rowId)
      groupSites.set(groupId, siteId)
      if (rowId === id) target = { id, siteId, groupId, generation }
    }
    return target
  })
  const scope = { organizationId: actor.organizationId, siteId: target?.siteId, groupId: target?.groupId }
  if (!target || !permissions.every(action => can(actor, { ...scope, action }, now))) deny(404)
  return target
}

export function assignmentFor(detail, { id, siteId, groupId, generation }) {
  const device = detail?.device
  if (device?.id !== id || device.site?.id !== siteId || device.group?.id !== groupId ||
      device.group.siteId !== siteId || device.enrollment?.generation !== generation) deny(404)
  const control = reportState(device.reportControl, id, generation)
  if (!nonempty(detail.scopeRevision) || !nonempty(device.editVersion)) deny(503)
  return { ...control, registryScope: detail.scopeRevision, editVersion: device.editVersion }
}

export function reportState(value, id, generation) {
  if (value?.id !== id || value.generation !== generation ||
      typeof value.suspended !== 'boolean' || !hex(value.revision, 64)) deny(503)
  return { suspended: value.suspended, rawRevision: value.revision }
}
