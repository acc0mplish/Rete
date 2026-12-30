import { types } from 'node:util'
import { isDeviceId } from '../../registry/validation.mjs'
import { eligiblePermissions } from './guard.mjs'
import { array, record } from './validation.mjs'

const scopeFields = ['organizationId', 'memberId', 'scopeRevision']
const workspacePermissions = ['device.read', 'export']

function lowerHex(value, length) {
  return typeof value === 'string' && value.length === length && /^[a-f0-9]+$/.test(value)
}

export function validScopeRevision(value) {
  return lowerHex(value, 32)
}

export function validRoleAction(action) {
  return action === 'inspect' || action === 'withdraw'
}

export function validRoleCookie(cookie) {
  return typeof cookie === 'string' && /^__Host-rete-session=[A-Za-z0-9_-]{43}$/.test(cookie)
}

export function roleCommand(action, value) {
  if (!validRoleAction(action)) return
  const withdrawal = action === 'withdraw'
  try {
    const fields = withdrawal ? [...scopeFields, 'revision', 'permission'] : scopeFields
    const { organizationId, memberId, scopeRevision, revision, permission } = record(value, fields)
    if (!isDeviceId(organizationId) || !isDeviceId(memberId) || !validScopeRevision(scopeRevision)) return
    const scope = { organizationId, memberId, scopeRevision }
    if (!withdrawal) return scope
    if (lowerHex(revision, 64) && workspacePermissions.includes(permission)) {
      return { ...scope, revision, permission }
    }
  } catch {
    return undefined
  }
}

export function parseRoleCommand(action, body) {
  if (typeof body !== 'string' || body.length > 4096) return
  try {
    const command = roleCommand(action, JSON.parse(body))
    if (command && JSON.stringify(command) === body) return command
  } catch {
    return undefined
  }
}

function checkedPermissions(value, eligible) {
  if (types.isProxy(value) || !Array.isArray(value) || value.length > eligible.length) return
  const permissions = array(value)
  if (new Set(permissions).size === permissions.length &&
      permissions.every(permission => eligible.includes(permission))) return permissions
}

export function roleReceipt(action, command, value, fromAdapter = false) {
  const { organizationId, memberId, scopeRevision } = command
  const scope = { organizationId, memberId, scopeRevision }
  const inspect = action === 'inspect'
  const fields = fromAdapter ? (inspect ? ['organizationId', 'memberId'] : ['memberId']) : scopeFields
  try {
    const receipt = record(value, [...fields, ...(inspect ? ['revision', 'permissions'] : ['permission', 'generation'])])
    if (receipt.memberId !== memberId ||
        ((!fromAdapter || inspect) && receipt.organizationId !== organizationId) ||
        (!fromAdapter && receipt.scopeRevision !== scopeRevision)) return
    if (inspect) {
      const { revision } = receipt
      const permissions = checkedPermissions(receipt.permissions,
        fromAdapter ? eligiblePermissions : workspacePermissions)
      if (lowerHex(revision, 64) && permissions) {
        return { ...scope, revision, permissions: permissions.filter(key => workspacePermissions.includes(key)) }
      }
    } else {
      const { permission, generation } = receipt
      if (permission === command.permission && Number.isSafeInteger(generation) && generation > 0) {
        return { ...scope, permission, generation }
      }
    }
  } catch {
    return undefined
  }
}
