import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  hasEmptyBody, launchName, revisionPattern, sameWorkspaceOrigin, sessionHeaders,
  sessionName, sessionPath, tokenPattern, workspaceCookies,
} from './session-headers.mjs'

const actionHeader = 'x-rete-workspace-action'
const revisionHeader = 'x-rete-session-revision'
const cookieFlags = '; Secure; HttpOnly; SameSite=Strict'

function failure(res, status) {
  if (res.destroyed || res.headersSent) return
  if (status === 405) res.setHeader('Allow', 'POST')
  res.setHeader('Connection', 'close')
  res.writeHead(status).end()
}

function sessionResult(res, scopeRevision) {
  res.writeHead(200, { 'Content-Type': 'application/json' })
    .end(JSON.stringify({ scopeRevision }))
}

function deliverLogin(res, cookie, scopeRevision) {
  if (res.destroyed) return Promise.resolve(false)
  return new Promise(resolve => {
    const settle = delivered => {
      res.off?.('finish', onFinish)
      res.off?.('close', onClose)
      res.off?.('error', onError)
      resolve(delivered)
    }
    const onFinish = () => settle(true)
    const onClose = () => settle(false)
    const onError = () => settle(false)
    res.once?.('finish', onFinish)
    res.once?.('close', onClose)
    res.once?.('error', onError)
    try {
      res.setHeader('Set-Cookie', cookie + '; Path=/' + cookieFlags)
      sessionResult(res, scopeRevision)
      if (res.writableFinished ?? res.writableEnded) settle(true)
    } catch {
      if (!res.headersSent) res.removeHeader('Set-Cookie')
      else res.destroy()
      settle(false)
    }
  })
}

export function createWorkspaceSession(fixture, origin) {
  const launchToken = randomBytes(32).toString('base64url')
  const launchBytes = Buffer.from(launchToken)
  let activeCookie
  let queue = Promise.resolve()

  async function current(cookie) {
    if (!cookie) return null
    const session = await fixture.workspaceCurrent(cookie)
    if (session === null) return null
    if (typeof session?.scopeRevision !== 'string' || !revisionPattern.test(session.scopeRevision)) {
      throw new Error('Invalid workspace session response')
    }
    return session
  }

  async function dispatch(res, action, cookie, revision) {
    if (res.destroyed) return
    const session = await current(cookie)
    if (action === 'current') {
      if (session) return sessionResult(res, session.scopeRevision)
      return failure(res, 401)
    }
    if (action === 'logout') {
      if (!session) return failure(res, 401)
      if (revision !== session.scopeRevision) return failure(res, 409)
      if (res.destroyed) return
      if (await fixture.workspaceLogout(cookie, revision) !== true) return failure(res, 409)
      if (activeCookie === cookie) activeCookie = undefined
      if (!res.destroyed) res.writeHead(204).end()
      return
    }

    if (session || (activeCookie !== cookie && await current(activeCookie))) return failure(res, 409)
    if (res.destroyed) return
    const login = await fixture.workspaceLogin()
    const issued = login?.cookie
    const scopeRevision = login?.scopeRevision
    if (typeof issued !== 'string' || !issued.startsWith(sessionName + '=') ||
        !tokenPattern.test(issued.slice(sessionName.length + 1)) ||
        typeof scopeRevision !== 'string' || !revisionPattern.test(scopeRevision)) {
      return failure(res, 503)
    }

    activeCookie = issued
    if (!await deliverLogin(res, issued, scopeRevision)) {
      if (await fixture.workspaceLogout(issued, scopeRevision) === true) activeCookie = undefined
      failure(res, 503)
    }
  }

  return {
    launchCookie() {
      return launchName + '=' + launchToken + '; Path=' + sessionPath + cookieFlags
    },
    async serve(req, res) {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      if (req.url !== sessionPath) return failure(res, 400)
      if (req.method !== 'POST') return failure(res, 405)
      const headers = sessionHeaders(req)
      if (!headers) return failure(res, 400)
      if (!sameWorkspaceOrigin(req, headers, origin)) return failure(res, 403)
      const action = headers.get(actionHeader)
      const revision = headers.get(revisionHeader)
      if (!['current', 'login', 'logout'].includes(action) ||
          (action === 'logout' ? !revisionPattern.test(revision) : revision !== undefined) ||
          !await hasEmptyBody(req, headers)) return failure(res, 400)

      const cookies = workspaceCookies(headers.get('cookie'))
      if (!cookies) return failure(res, 400)
      const launch = cookies.get(launchName)
      if (!launch || !timingSafeEqual(Buffer.from(launch), launchBytes)) return failure(res, 403)
      const session = cookies.get(sessionName)
      const cookie = session === undefined ? undefined : sessionName + '=' + session
      // Serialize authorization, mutation, and failed-delivery rollback.
      queue = queue.then(() => dispatch(res, action, cookie, revision)).catch(() => failure(res, 503))
      await queue
    },
  }
}
