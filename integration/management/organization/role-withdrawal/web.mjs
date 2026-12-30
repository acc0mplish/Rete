import { bodyLength, browserHeaders, readBody, reply, sameOrigin } from '../teams/https-handler.mjs'
import {
  parseRoleCommand, roleCommand, roleReceipt, validRoleAction, validRoleCookie, validScopeRevision,
} from './web-wire.mjs'

const path = '/synthetic/organization/roles'
const actionHeader = 'x-rete-role-action'
const errors = Object.freeze({
  400: 'invalid-role-request',
  401: 'organization-login-required',
  403: 'role-forbidden',
  409: 'role-changed',
  503: 'role-unavailable',
})

function failure(status) {
  return { status, body: { error: errors[status] } }
}

function knownStatus(status) {
  return Number.isInteger(status) && Object.hasOwn(errors, status) ? status : 503
}

export function createWorkspaceRoleEndpoint({ roles, workspaceCurrent }) {
  return async function endpoint(cookie, action, value) {
    const command = roleCommand(action, value)
    if (!command) return failure(400)
    if (cookie === undefined || cookie === null) return failure(401)
    if (!validRoleCookie(cookie)) return failure(400)
    const { organizationId, memberId, scopeRevision, revision, permission } = command
    try {
      const current = await workspaceCurrent(cookie)
      if (current === null) return failure(401)
      const currentRevision = current?.scopeRevision
      if (!validScopeRevision(currentRevision)) return failure(503)
      if (currentRevision !== scopeRevision) return failure(403)
    } catch {
      return failure(503)
    }

    // Keep the current workspace check and the signed adapter call in the same turn.
    const request = { headers: { cookie }, socket: { encrypted: true } }
    try {
      const result = action === 'inspect'
        ? roles.inspect(request, { organizationId, memberId })
        : roles.withdraw(request, { organizationId, memberId, revision, permission })
      const body = roleReceipt(action, command, result, true)
      return body ? { status: 200, body } : failure(503)
    } catch (error) {
      return failure(knownStatus(error?.status))
    }
  }
}

export async function serveRole(req, res, origin, endpoint) {
  const reject = status => {
    res.setHeader('Connection', 'close')
    return reply(res, status, failure(status).body)
  }
  if (req.url !== path || req.method !== 'POST') return reject(400)
  const headers = browserHeaders(req, actionHeader)
  const action = headers?.get(actionHeader)
  if (!validRoleAction(action)) return reject(400)
  if (!sameOrigin(req, headers, origin, actionHeader, action)) return reject(403)
  const length = bodyLength(req.method, headers)
  if (length === undefined) return reject(400)
  const source = await readBody(req, length)
  if (req.complete !== true) return reject(400)
  const command = parseRoleCommand(action, source)
  if (!command) return reject(400)
  const cookie = headers.get('cookie')
  if (!cookie) return reject(401)

  let body
  try {
    // An injected endpoint cannot change the scope used to validate its receipt.
    const result = await endpoint(cookie, action, { ...command })
    const status = result?.status
    if (status !== 200) return reject(knownStatus(status))
    body = roleReceipt(action, command, result.body)
  } catch {
    return reject(503)
  }
  return body ? reply(res, 200, body) : reject(503)
}
