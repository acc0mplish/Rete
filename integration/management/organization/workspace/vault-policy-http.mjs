import {
  launchName, revisionPattern, sameWorkspaceOrigin, sessionName, workspaceCookies,
} from './session-headers.mjs'
import {
  canonicalVaultPolicyDuty, parseVaultPolicyCommand, vaultPolicyAction, vaultPolicyBodyLength,
  vaultPolicyDirectoryMaxAge, vaultPolicyHeaders, vaultPolicyPath, vaultPolicyResponse,
} from './vault-policy-wire.mjs'
import { readBody } from '../teams/https-handler.mjs'

function fail(res, status) {
  if (res.destroyed || res.headersSent) return
  res.setHeader('Connection', 'close')
  res.writeHead(status).end()
}

function success(res, body) {
  if (res.destroyed || res.headersSent) return
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}

export async function serveVaultPolicy(req, res, origin, workspaceDuty, store) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  if (req.method !== 'POST' || req.url !== vaultPolicyPath) return fail(res, 400)
  const headers = vaultPolicyHeaders(req)
  if (!headers) return fail(res, 400)
  if (!sameWorkspaceOrigin(req, headers, origin)) return fail(res, 403)
  const revision = headers.get('x-rete-session-revision')
  if (headers.get('x-rete-workspace-action') !== vaultPolicyAction ||
      typeof revision !== 'string' || !revisionPattern.test(revision)) return fail(res, 400)
  const cookies = workspaceCookies(headers.get('cookie'))
  if (!cookies || cookies.has(launchName)) return fail(res, 400)
  const token = cookies.get(sessionName)
  if (token === undefined) return fail(res, 401)
  const length = vaultPolicyBodyLength(headers)
  if (length === undefined) return fail(res, 400)

  const source = await readBody(req, length)
  if (source === undefined || req.complete !== true) return fail(res, 400)
  const command = parseVaultPolicyCommand(source)
  if (!command) return fail(res, 400)

  const cookie = sessionName + '=' + token
  async function verify() {
    try {
      const result = await workspaceDuty(cookie)
      if (result === null) return { status: 401 }
      const duty = canonicalVaultPolicyDuty(result)
      if (!duty) return { status: 503 }
      if (Date.now() - duty.directorySyncedAt > vaultPolicyDirectoryMaxAge) return { status: 401 }
      if (duty.duty !== 'admin') return { status: 403 }
      if (duty.scopeRevision !== revision) return { status: 403 }
      return { duty }
    } catch {
      return { status: 503 }
    }
  }

  const current = await verify()
  if (current.status !== undefined) return fail(res, current.status)
  if (command.action === 'read') {
    let body
    try {
      body = vaultPolicyResponse(store.read())
    } catch {
      return fail(res, 503)
    }
    return body ? success(res, body) : fail(res, 503)
  }

  // Recheck the authenticated admin and directory freshness immediately before commit.
  const fresh = await verify()
  if (fresh.status !== undefined) return fail(res, fresh.status)
  if (fresh.duty.principalId !== current.duty.principalId ||
      fresh.duty.scopeRevision !== current.duty.scopeRevision) return fail(res, 403)
  let body
  try {
    body = vaultPolicyResponse(store.save({
      revision: command.revision,
      onePassword: command.onePassword,
      bitwarden: command.bitwarden,
      actor: fresh.duty.principalId,
    }))
  } catch (error) {
    return fail(res, error?.status === 409 ? 409 : 503)
  }
  return body ? success(res, body) : fail(res, 503)
}
