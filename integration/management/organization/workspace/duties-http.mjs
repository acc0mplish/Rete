import {
  hasEmptyBody, launchName, revisionPattern, sameWorkspaceOrigin, sessionHeaders, sessionName,
  workspaceCookies,
} from './session-headers.mjs'

export const dutiesPath = '/synthetic/organization/duties'
const fields = ['organizationId', 'principalId', 'scopeRevision', 'duty', 'directorySyncedAt']
const principals = new Map([['admin', 'admin'], ['roster', 'roster-admin'], ['devices', 'device-reader']])

function canonicalDuty(result) {
  if (result === null || typeof result !== 'object') return
  const keys = Reflect.ownKeys(result)
  if (keys.length !== fields.length || fields.some((key, index) => key !== keys[index])) return
  const entries = fields.map(key => [key, Object.getOwnPropertyDescriptor(result, key)])
  if (entries.some(([, descriptor]) => !descriptor?.enumerable ||
      !Object.hasOwn(descriptor, 'value'))) return
  const duty = Object.fromEntries(entries.map(([key, descriptor]) => [key, descriptor.value]))
  const { organizationId, principalId, scopeRevision, duty: profile, directorySyncedAt } = duty
  if (organizationId !== 'synthetic-org' || typeof principalId !== 'string' ||
      principals.get(profile) !== principalId || typeof scopeRevision !== 'string' ||
      scopeRevision.length !== 32 || !revisionPattern.test(scopeRevision) ||
      !Number.isFinite(directorySyncedAt) ||
      directorySyncedAt <= 0 || directorySyncedAt > Date.now()) return
  return duty
}

function fail(res, status) {
  if (res.destroyed || res.headersSent) return
  res.writeHead(status, { Connection: 'close' }).end()
}

export async function serveDuties(req, res, origin, workspaceDuty) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  if (req.method !== 'POST' || req.url !== dutiesPath) return fail(res, 400)
  const headers = sessionHeaders(req)
  if (!headers) return fail(res, 400)
  if (!sameWorkspaceOrigin(req, headers, origin)) return fail(res, 403)
  const revision = headers.get('x-rete-session-revision')
  const cookies = workspaceCookies(headers.get('cookie'))
  if (headers.get('x-rete-workspace-action') !== 'duties' || !revisionPattern.test(revision) ||
      !cookies || cookies.has(launchName) ||
      !await hasEmptyBody(req, headers)) return fail(res, 400)
  const token = cookies.get(sessionName)
  if (token === undefined) return fail(res, 401)

  try {
    const result = await workspaceDuty(sessionName + '=' + token)
    if (result === null) return fail(res, 401)
    const duty = canonicalDuty(result)
    if (!duty) return fail(res, 503)
    if (duty.scopeRevision !== revision) return fail(res, 403)
    if (!res.destroyed) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(duty))
    }
  } catch {
    return fail(res, 503)
  }
}
