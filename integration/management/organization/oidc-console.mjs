import { performance } from 'node:perf_hooks'
import { createLoginDeadline } from '../login-deadline.mjs'
import { validPrincipal, validTime } from './session.mjs'
import { createAuth } from '../auth.mjs'
import { fail, isDeviceId } from '../registry/validation.mjs'
import { createOrganizationConsole } from './console.mjs'
import { createSessionRecovery } from './recovery-session/adapter.mjs'
import { createSessionJobs } from './job-session/adapter.mjs'

export async function createAuthenticatedOrganizationConsole({
  config, directory, registry, inventory, clock, recoveryAudit, recoveryProvider, jobAudit, withdrawalStore,
  enableReportControl, onAuthReady,
}) {
  if (onAuthReady !== undefined && typeof onAuthReady !== 'function') fail(400, 'invalid-on-auth-ready')
  if (recoveryAudit !== undefined && typeof recoveryAudit !== 'function') fail(400, 'invalid-recovery-audit')
  if (recoveryProvider !== undefined &&
      (typeof recoveryAudit !== 'function' || typeof recoveryProvider?.send !== 'function')) {
    fail(400, 'invalid-recovery-provider')
  }
  if (jobAudit !== undefined && typeof jobAudit !== 'function') fail(400, 'invalid-job-audit')
  const oidc = { ...config.oidc }
  if (oidc.requireAdminMfa !== true) fail(400, 'organization-admin-mfa-required')
  const organizationId = config.organization?.id
  if (!isDeviceId(organizationId)) fail(400, 'invalid-organization')

  function matches(principal, member, issuer, subject) {
    if (!member || !principal || config.organization?.id !== organizationId ||
        issuer !== oidc.issuer || principal.issuer !== issuer || principal.subject !== subject ||
        member.issuer !== issuer || member.subject !== subject ||
        principal.organizationId !== organizationId || principal.source !== 'oidc' ||
        principal.id !== member.id || principal.role !== member.role) return false

    // The registry grants admins all configured sites and viewers only their assigned sites.
    const configuredSites = new Set(config.sites.map(site => site.id))
    return Array.isArray(principal.sites) && principal.sites.every(site =>
      configuredSites.has(site) && (member.role === 'admin' || member.sites.includes(site)))
  }

  const boundDirectory = {
    resolve({ issuer, subject }) {
      const principal = directory.resolve({ issuer, subject })
      const member = config.members.find(entry => entry.issuer === issuer && entry.subject === subject)
      return matches(principal, member, issuer, subject) ? principal : null
    },
    list() {
      return directory.list()
    },
  }

  let withdrawalScope
  if (withdrawalStore !== undefined) {
    const { createWithdrawalScope } = await import('./role-withdrawal/scope.mjs')
    withdrawalScope = createWithdrawalScope({
      organizationId, directory: boundDirectory, clock, store: withdrawalStore,
    })
  }
  const effectiveDirectory = withdrawalScope?.directory ?? boundDirectory

  const auth = await createAuth({
    origin: config.origin,
    oidc,
    get members() { return config.members },
  })
  const bindings = new Map()

  function authority(member) {
    const { issuer, subject } = member
    const actor = withdrawalScope ? effectiveDirectory.resolve({ issuer, subject }) :
      directory.resolve({ issuer, subject })
    const now = clock()
    if (!validTime(now) || !validPrincipal(actor, organizationId, now) ||
        !matches(actor, member, issuer, subject)) return null
    return JSON.stringify([actor.id, issuer, subject, actor.role, actor.revision,
      actor.permissions, actor.sites, actor.groups])
  }

  // Only createAuth emits a nonempty session cookie, synchronously at callback success.
  // Pass the issued pair straight back through its own session parser.
  function bindIssuedSession(headers) {
    const issued = headers.find(value => value.startsWith('__Host-rete-session='))
    if (!issued) return
    const req = { headers: { cookie: issued.split(';', 1)[0] }, socket: { encrypted: true } }
    const member = auth.member(req)
    if (!member) return
    const revision = auth.sessionRevision(req)
    const stamp = authority(member)
    const wall = Date.now()
    const mono = performance.now()
    const remaining = auth.sessionRemainingMs(req)
    const authTimeMs = auth.sessionAuthTimeMs(req)
    if (!revision || !stamp || !remaining) return
    const observeLogin = jobAudit === undefined ? null : auth.observeLogin(req)
    for (const [key, entry] of bindings) {
      if (!entry.deadline.active(wall, mono)) bindings.delete(key)
    }
    if (bindings.size >= 4096) bindings.delete(bindings.keys().next().value)
    bindings.set(revision, {
      stamp, deadline: createLoginDeadline(wall, mono, remaining),
      ...(authTimeMs !== undefined && { authTimeMs }),
      ...(observeLogin && { observeLogin }),
    })
  }

  function handle(req, res) {
    return auth.handle(req, {
      get headersSent() { return res.headersSent },
      setHeader(name, value) {
        if (req.method === 'GET' && name === 'Set-Cookie' && Array.isArray(value)) {
          bindIssuedSession(value)
        }
        return res.setHeader(name, value)
      },
      writeHead: (...args) => res.writeHead(...args),
    })
  }

  function authenticate(req) {
    const member = auth.member(req)
    const sessionRevision = auth.sessionRevision(req)
    const authTimeMs = auth.sessionAuthTimeMs(req)
    return boundLogin(member, sessionRevision, authTimeMs)
  }

  function boundLogin(member, sessionRevision, authTimeMs = bindings.get(sessionRevision)?.authTimeMs) {
    const binding = bindings.get(sessionRevision)
    if (!member || !binding || authTimeMs !== binding.authTimeMs) return null
    if (!binding.deadline.active(Date.now(), performance.now()) || binding.stamp !== authority(member)) {
      bindings.delete(sessionRevision)
      return null
    }
    const { issuer, subject } = member
    return {
      organizationId, issuer, subject, sessionRevision, mfa: member.role === 'admin',
      ...(binding.authTimeMs !== undefined && { authTimeMs: binding.authTimeMs }),
    }
  }

  function liveJobLogin(ref) {
    const observeLogin = bindings.get(ref)?.observeLogin
    const current = observeLogin?.()
    if (!current || current.revision !== ref) return null
    const login = boundLogin(current.member, ref)
    return login && observeLogin()?.revision === ref ? login : null
  }

  const console = createOrganizationConsole({
    organizationId, directory: effectiveDirectory, registry, inventory, clock, authenticate,
  })

  const orgConsole = Object.freeze({
    ...console,
    async open(req) {
      const cookie = req?.headers?.cookie
      const request = {
        headers: { cookie: typeof cookie === 'string' ? cookie : undefined },
        socket: { encrypted: req?.socket?.encrypted === true },
      }
      const session = await console.open(request)
      // Directory sync can run while the console awaits its login check.
      if (!authenticate(request)) fail(401, 'organization-session-changed')
      return session
    },
  })
  let reportControl
  if (enableReportControl === true) {
    const { createWorkspaceReportControl } = await import('./report-control/authority.mjs')
    reportControl = createWorkspaceReportControl({
      organizationId, authenticate, directory: effectiveDirectory, registry, inventory, clock,
    })
  }
  let recovery
  let handleRecovery
  if (recoveryAudit !== undefined) {
    recovery = createSessionRecovery({
      directory: effectiveDirectory, clock, authenticate, recoveryAudit,
      ...(recoveryProvider !== undefined && { recoveryProvider }),
    })
  }
  if (recoveryProvider !== undefined) {
    const { createRecoveryHandler } = await import('./recovery-session/http.mjs')
    handleRecovery = createRecoveryHandler({
      recovery, origin: config.origin, loginFresh: auth.loginFresh,
    })
  }
  if (onAuthReady !== undefined && recoveryProvider !== undefined) {
    await onAuthReady(Object.freeze({ ...auth, handle }))
  }
  return Object.freeze({
    handle, console: orgConsole,
    ...(enableReportControl === true && { reportControl }),
    ...(withdrawalScope && { roles: withdrawalScope.bind(authenticate) }),
    ...(recovery !== undefined && { recovery }),
    ...(recoveryProvider !== undefined && {
      loginFresh: (req, res) => auth.loginFresh(req, res),
      handleRecovery: (req, res) => handleRecovery(req, res),
    }),
    ...(jobAudit !== undefined && {
      jobs: createSessionJobs({
        organizationId, directory: effectiveDirectory, registry, inventory, clock,
        authenticate, liveLogin: liveJobLogin, jobAudit,
      }),
    }),
  })
}
