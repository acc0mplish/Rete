import { createHash } from 'node:crypto'
import { createActiveBindingGuard, createOrganizationGuard } from './binding-integrity.mjs'
import { advanceSupport, projectSupport, staleSupport, supportActions, supportRevision } from './support-lifecycle.mjs'
import { prepareSupportHistory, supportReviewRevision } from './support-history.mjs'
import { prepareSupportReceipts, requireSupportWrite, supportTransaction } from './support-receipts.mjs'
import { fail, isDeviceId, isSiteId } from './validation.mjs'

const hash = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const bounded = value => typeof value === 'string' && value.length > 0 && value.length <= 512 &&
  !/[\p{Cc}\p{Cs}]/u.test(value)
const missing = () => fail(404, 'not-found')
const denied = () => fail(403, 'forbidden')
const invalid = () => fail(400, 'invalid-support')

function parseCommand(input) {
  const keys = ['action', 'site', 'deviceId', 'generation', 'revision', 'authorityRevision']
  if (!input || ![Object.prototype, null].includes(Object.getPrototypeOf(input)) ||
      Reflect.ownKeys(input).length !== keys.length) invalid()
  const command = {}
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key)
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid()
    command[key] = descriptor.value
  }
  const { action, site, deviceId, generation, revision, authorityRevision } = command
  if (!supportActions.includes(action) || !isSiteId(site) || !isDeviceId(deviceId) ||
      !Number.isSafeInteger(generation) || generation < 1 ||
      (action === 'open' ? revision !== null : typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) ||
      !bounded(authorityRevision)) invalid()
  return command
}

// Internal adapter. The trusted verifier must resolve current synthetic authority
// from the principal, including the exact installation binding for host events.
export function createSupportQueue({ db, registry, organizationId, synthetic, verifyContext }) {
  if (synthetic !== true || !isDeviceId(organizationId) || typeof verifyContext !== 'function') denied()
  const checkOrganization = createOrganizationGuard(db, organizationId)
  const checkBinding = createActiveBindingGuard(db, organizationId)
  const { audit, history } = supportTransaction(db, () => {
    checkOrganization()
    db.exec(`
      CREATE TABLE IF NOT EXISTS support_queue (
        binding TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        site TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation > 0),
        revision INTEGER NOT NULL CHECK (revision > 0),
        owner TEXT,
        controller_ack INTEGER NOT NULL DEFAULT 0 CHECK (controller_ack IN (0, 1)),
        host_ack INTEGER NOT NULL DEFAULT 0 CHECK (host_ack BETWEEN 0 AND controller_ack),
        revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
        host_stop INTEGER NOT NULL DEFAULT 0 CHECK (host_stop BETWEEN 0 AND revoked),
        CHECK (owner IS NOT NULL OR controller_ack = 0),
        CHECK (owner IS NULL OR revoked = 0)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS support_queue_site_owner ON support_queue(site, owner);
      CREATE INDEX IF NOT EXISTS support_queue_device ON support_queue(device_id);
      CREATE TABLE IF NOT EXISTS support_offboarded (
        site TEXT NOT NULL,
        actor TEXT NOT NULL,
        PRIMARY KEY (site, actor)
      ) STRICT;
    `)
    return { audit: prepareSupportReceipts(db), history: prepareSupportHistory(db) }
  })
  const current = `
    FROM assignment AS a JOIN installation AS i USING (id, generation)
    WHERE i.active = 1
  `
  const findBinding = db.prepare(`SELECT a.binding, i.fingerprint ${current} AND a.site = ? AND a.id = ? AND a.generation = ?`)
  const list = db.prepare(`
    SELECT a.binding, i.fingerprint ${current}
    AND a.site = ? AND EXISTS (SELECT 1 FROM support_queue WHERE binding = a.binding)
    ORDER BY a.id
  `)
  const find = db.prepare('SELECT * FROM support_queue WHERE binding = ?')
  // Registration replaces the assignment. Only pending cleanup survives on its original binding.
  const pending = '(owner IS NOT NULL OR (revoked = 1 AND host_stop = 0))'
  const verified = 'binding NOT IN (SELECT binding FROM support_legacy_quarantine)'
  const retired = `
    SELECT q.* FROM support_queue AS q
    WHERE q.site = ? AND ${pending} AND ${verified}
      AND NOT EXISTS (SELECT 1 FROM assignment AS a WHERE a.binding = q.binding)
  `
  const backlog = db.prepare(`${retired} ORDER BY device_id, generation`)
  const cleanup = db.prepare(`${retired} AND device_id = ? AND generation = ?`)
  // Include return moves too. A same-site quarantine without a move cannot
  // independently establish that the current installation ever changed sites.
  const moved = `(q.site <> ? OR EXISTS (
    SELECT 1 FROM enrollment_event e WHERE e.id = q.device_id
      AND e.generation = q.generation AND e.kind = 'moved'
  ))`
  const otherPending = db.prepare(`
    SELECT q.* FROM support_queue q WHERE device_id = ? AND generation = ? AND binding <> ?
      AND (${verified} OR ${moved})
  `)
  const add = db.prepare(`
    INSERT INTO support_queue (binding, device_id, site, generation, revision) VALUES (?, ?, ?, ?, 1)
  `)
  const save = db.prepare(`
    UPDATE support_queue SET revision = ?, owner = ?, controller_ack = ?, host_ack = ?, revoked = ?, host_stop = ?
    WHERE binding = ? AND revision = ?
  `)
  const blocked = db.prepare('SELECT 1 FROM support_offboarded WHERE site = ? AND actor = ?')
  const block = db.prepare('INSERT INTO support_offboarded VALUES (?, ?)')
  const owned = db.prepare(`SELECT * FROM support_queue WHERE site = ? AND owner = ? AND ${verified} ORDER BY binding`)

  function authorize(principal, site, role, target) {
    checkOrganization()
    const context = verifyContext(principal)
    const { issuer, subject, id } = context?.actor ?? {}
    if (role === undefined && ['operator', 'dispatcher'].includes(context?.role)) role = context.role
    if (context?.synthetic !== true || context.organizationId !== organizationId || context.role !== role ||
        role === undefined || !bounded(issuer) || !bounded(subject) || !isDeviceId(id) ||
        !bounded(context.revision)) denied()
    const actor = hash(issuer, subject)
    if (role === 'host') {
      if (!target.binding || context.site !== site || context.binding !== target.binding) missing()
    } else {
      const access = registry.me({ id, issuer, subject })
      if (access.organization.id !== organizationId || access.scopeRevision !== context.scopeRevision ||
          (role === 'dispatcher' && access.principal.role !== 'admin')) denied()
      if (!access.scope.sites.some(entry => entry.id === site)) missing()
      if (role === 'operator' && blocked.get(site, actor)) denied()
    }
    return { actor, role, revision: context.revision, identity: hash(id, issuer, subject, context.scopeRevision ?? null) }
  }

  function update(row, action, authority) {
    const next = advanceSupport(row, action, authority.actor)
    requireSupportWrite(save.run(next.revision, next.owner, next.controller_ack, next.host_ack,
      next.revoked, next.host_stop, row.binding, row.revision))
    audit(next, action, authority.actor, hash(authority.revision), row.owner)
    return next
  }

  function reviewedRows(site, authority) {
    const items = list.all(site).map(target => {
      checkBinding(target)
      return history.project(find.get(target.binding), authority, false)
    })
    if (authority.role === 'dispatcher') {
      for (const row of history.retired.all(site)) items.push(history.project(row, authority, true))
    }
    return { site, reviewRevision: supportReviewRevision(site, authority), items }
  }

  function listQueue(principal, site, reviewed) {
    if (!isSiteId(site)) invalid()
    return supportTransaction(db, () => {
      const authority = authorize(principal, site)
      history.verify(site)
      if (reviewed) {
        const view = reviewedRows(site, authority)
        const current = authorize(principal, site)
        if (view.reviewRevision !== supportReviewRevision(site, current)) staleSupport()
        return view
      }
      const { actor, role } = authority
      const requests = list.all(site).map(target => {
        checkBinding(target)
        return projectSupport(find.get(target.binding), actor)
      })
      if (role === 'dispatcher') {
        for (const row of backlog.all(site)) requests.push(projectSupport(row, actor))
      }
      return requests
    }, 'BEGIN')
  }

  function mutateQueue(principal, input, reviewed) {
    const command = parseCommand(input)
    const { action, site, deviceId, generation, revision, authorityRevision } = command
    const role = ['host-ack', 'host-stop'].includes(action) ? 'host'
      : ['open', 'revoke', 'offboard'].includes(action) ? 'dispatcher' : 'operator'
    return supportTransaction(db, () => {
      const original = ['revoke', 'offboard', 'host-stop'].includes(action)
        && cleanup.all(site, deviceId, generation).find(row => supportRevision(row) === revision)
      const target = original || findBinding.get(site, deviceId, generation)
      const authority = authorize(principal, site, role, target ?? {})
      history.verify(site)
      if (!target) missing()
      if (!original) checkBinding(target)
      if (!reviewed) {
        if (authority.revision !== authorityRevision) staleSupport()
      } else if (action === 'open' || role === 'host' ||
          authorityRevision !== supportReviewRevision(site, authority)) staleSupport()
      const row = find.get(target.binding)
      if ((row ? supportRevision(row) : null) !== revision) staleSupport()
      if (action === 'open' || action === 'claim') {
        for (const prior of otherPending.all(deviceId, generation, target.binding, site)) {
          if (!history.released(prior)) staleSupport()
        }
      }
      if (action === 'offboard' && !row.owner) staleSupport()

      const currentAuthority = authorize(principal, site, role, target)
      if (currentAuthority.identity !== authority.identity || currentAuthority.revision !== authority.revision) {
        staleSupport()
      }
      const result = next => !reviewed
        ? projectSupport(next, authority.actor)
        : reviewedRows(site, currentAuthority)
      if (action === 'open') {
        requireSupportWrite(add.run(target.binding, deviceId, site, generation))
        history.record(target.binding)
        history.verify(site)
        const opened = find.get(target.binding)
        audit(opened, action, authority.actor, hash(authority.revision), null)
        return result(opened)
      }
      if (action === 'offboard') {
        requireSupportWrite(block.run(site, row.owner))
        let selected
        for (const assigned of owned.all(site, row.owner)) {
          const next = update(assigned, action, authority)
          if (next.binding === row.binding) selected = next
        }
        return result(selected)
      }
      return result(update(row, action, authority))
    })
  }

  return Object.freeze({
    list: (principal, site) => listQueue(principal, site, false),
    mutate: (principal, input) => mutateQueue(principal, input),
    listReviewed: (principal, site) => listQueue(principal, site, true),
    mutateReviewed: (principal, input) => mutateQueue(principal, input, true),
  })
}
