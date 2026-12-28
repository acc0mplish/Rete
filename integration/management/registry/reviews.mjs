import { createHash, randomUUID } from 'node:crypto'
import { createQueueEscalation, reconcileQueueEscalation } from './queue-escalation.mjs'
import { fail } from './validation.mjs'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const stale = () => fail(409, 'stale-review')
const unavailable = () => fail(503, 'unavailable')
const matches = (row, expected) =>
  row && Object.entries(expected).every(([key, value]) => row[key] === value)
const delayedStates = new Set(['delayed', 'long-unreported', 'never-reported'])
const statusOrder = { new: 0, unclaimed: 1, mine: 2, other: 3 }
const actorHash = ({ issuer, subject, id }) => hash([issuer, subject, id])

function compareQueueItems(left, right) {
  if (left.status !== right.status) return statusOrder[left.status] - statusOrder[right.status]
  if (left.cause !== right.cause) return left.cause === 'collection-outage' ? -1 : 1
  if (left.affected !== right.affected) return right.affected - left.affected
  if (left.siteId < right.siteId) return -1
  if (left.siteId > right.siteId) return 1
  return 0
}

export function reconcileReviews(db, sites, outages) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS assignment_site_id ON assignment(site, id);
    CREATE TABLE IF NOT EXISTS site_review_outage (
      site TEXT PRIMARY KEY,
      active INTEGER NOT NULL CHECK (active IN (0, 1)),
      last_confirmed_at TEXT,
      generation TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS site_review (
      site TEXT NOT NULL,
      basis TEXT NOT NULL,
      acknowledged_by TEXT NOT NULL,
      acknowledged_actor TEXT NOT NULL,
      acknowledged_at TEXT NOT NULL,
      owner TEXT,
      owner_actor TEXT,
      claimed_at TEXT,
      PRIMARY KEY (site, basis)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS site_review_audit (
      site TEXT NOT NULL,
      basis TEXT NOT NULL,
      action TEXT NOT NULL,
      actor TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      received_at TEXT NOT NULL,
      PRIMARY KEY (site, basis, action)
    ) STRICT;
  `)
  reconcileQueueEscalation(db)
  const remove = db.prepare('DELETE FROM site_review_outage WHERE site = ?')
  for (const { site } of db.prepare('SELECT site FROM site_review_outage').all()) {
    if (!sites.has(site)) remove.run(site)
  }
  const save = db.prepare(`
    INSERT INTO site_review_outage VALUES (?, ?, ?, ?)
    ON CONFLICT(site) DO UPDATE SET active = excluded.active,
      last_confirmed_at = excluded.last_confirmed_at, generation = excluded.generation
    WHERE active <> excluded.active OR last_confirmed_at IS NOT excluded.last_confirmed_at
  `)
  for (const site of sites.keys()) {
    const outage = outages.get(site)
    save.run(site, Number(outages.has(site)), outage?.lastConfirmedAt ?? null, randomUUID())
  }
}

function validateBody(body) {
  if (!body || typeof body !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(body)) ||
      Reflect.ownKeys(body).length !== 2 ||
      !Object.hasOwn(body, 'action') || !Object.hasOwn(body, 'revision') ||
      !['acknowledge', 'claim'].includes(body.action) ||
      typeof body.revision !== 'string' || body.revision.length !== 64 ||
      !/^[0-9a-f]{64}$/.test(body.revision)) fail(400, 'invalid-review')
}

export function createReviews(db, reportState) {
  const escalation = createQueueEscalation(db)
  const installations = db.prepare(`
    SELECT installation.*, assignment.binding,
      report_control.suspended AS report_suspended, report_control.revision AS report_control_revision
    FROM assignment INDEXED BY assignment_site_id
    CROSS JOIN installation USING (id, generation)
    LEFT JOIN report_control USING (id, generation)
    WHERE assignment.site = ? AND installation.active = 1
    ORDER BY assignment.id
  `)
  const findOutage = db.prepare('SELECT * FROM site_review_outage WHERE site = ?')
  const find = db.prepare('SELECT * FROM site_review WHERE site = ? AND basis = ?')
  const acknowledge = db.prepare(`
    INSERT INTO site_review (site, basis, acknowledged_by, acknowledged_actor, acknowledged_at)
    VALUES (?, ?, ?, ?, ?)
  `)
  const claim = db.prepare(`
    UPDATE site_review SET owner = ?, owner_actor = ?, claimed_at = ? WHERE site = ? AND basis = ?
  `)
  const audit = db.prepare('INSERT INTO site_review_audit VALUES (?, ?, ?, ?, ?, ?)')
  const findAudit = db.prepare('SELECT * FROM site_review_audit WHERE site = ? AND basis = ? AND action = ?')
  const totalChanges = db.prepare('SELECT total_changes() AS count')

  function diagnostic(siteId, asOf) {
    const declaration = findOutage.get(siteId)
    const outage = declaration?.active ? { lastConfirmedAt: declaration.last_confirmed_at } : null
    const affected = []
    const transitions = []
    for (const installation of installations.all(siteId)) {
      const { id, binding, sequence, report_suspended, report_control_revision } = installation
      if (report_control_revision > 0) transitions.push([id, binding, report_control_revision])
      if (report_suspended) continue
      const state = reportState(installation, asOf, outage)
      if (!outage && !delayedStates.has(state)) continue
      affected.push(outage ? [id, binding, state] : [id, binding, state, sequence])
    }
    if (!affected.length) return null
    const cause = outage ? 'collection-outage' : 'report-delay'
    const evidence = [siteId, cause, declaration?.generation, outage?.lastConfirmedAt, affected]
    if (transitions.length) evidence.push(transitions)
    const basis = hash(evidence)
    return { siteId, cause, affected: affected.length, basis }
  }

  function requireDiagnostic({ admin, allowed }, siteId, asOf) {
    if (!admin) fail(403, 'forbidden')
    if (!allowed.has(siteId)) fail(404, 'not-found')
    const current = diagnostic(siteId, asOf)
    if (!current) fail(404, 'not-found')
    return current
  }

  function project({ siteId, cause, affected, basis }, saved) {
    return {
      siteId, cause, affected,
      revision: hash([basis, saved?.owner_actor ? 2 : saved ? 1 : 0]),
      acknowledgedBy: saved?.acknowledged_by ?? null,
      acknowledgedAt: saved?.acknowledged_at ?? null,
      owner: saved?.owner ?? null,
      claimedAt: saved?.claimed_at ?? null,
    }
  }

  return {
    queue(scope, params, includeChanges, includeEscalation) {
      const { admin, allowed, configured, revision } = scope
      if (!admin) fail(403, 'forbidden')
      if (!(params instanceof URLSearchParams) || params.size !== 0) fail(400, 'invalid-query')
      const observing = includeEscalation === true
      if (observing && includeChanges !== true) fail(400, 'invalid-query')
      const observer = observing ? escalation.authorize(scope) : null
      const asOf = new Date().toISOString()
      const actor = actorHash(configured)
      const items = []
      const candidates = observing ? new Map() : null
      for (const siteId of allowed) {
        const current = diagnostic(siteId, asOf)
        if (!current) continue
        const { cause, affected, basis } = current
        const saved = find.get(siteId, basis)
        let status = 'new'
        if (saved) {
          if (saved.owner_actor === null) status = 'unclaimed'
          else status = saved.owner_actor === actor ? 'mine' : 'other'
        }
        const item = { siteId, cause, affected, status }
        if (includeChanges === true) item.changeRevision = hash([revision, basis])
        if (status === 'new') candidates?.set(siteId, basis)
        items.push(item)
      }
      if (observing) {
        const observations = escalation.observe(candidates, asOf, observer)
        for (const item of items) item.escalation = observations.get(item.siteId) ?? null
      }
      return { scopeRevision: revision, asOf, items: items.sort(compareQueueItems) }
    },
    read(scope, siteId, includeHistory) {
      const current = requireDiagnostic(scope, siteId, new Date().toISOString())
      if (includeHistory !== true) return project(current, find.get(siteId, current.basis))
      escalation.authorize(scope)
      return {
        ...project(current, find.get(siteId, current.basis)),
        history: escalation.history(siteId, current.basis),
      }
    },
    write(scope, siteId, body, includeHistory) {
      const now = new Date().toISOString()
      const current = requireDiagnostic(scope, siteId, now)
      const { basis } = current
      const withHistory = includeHistory === true
      if (withHistory) escalation.authorize(scope)
      const response = dto => withHistory ? { ...dto, history: escalation.history(siteId, basis) } : dto
      validateBody(body)
      const saved = find.get(siteId, basis)
      const dto = project(current, saved)
      if (body.revision !== dto.revision) stale()
      const { id } = scope.configured
      const actor = actorHash(scope.configured)
      const { action } = body
      const before = totalChanges.get().count
      let expected
      if (action === 'acknowledge') {
        if (saved?.acknowledged_actor === actor) return response(dto)
        if (saved) stale()
        if (acknowledge.run(siteId, basis, id, actor, now).changes !== 1) unavailable()
        expected = {
          site: siteId, basis,
          acknowledged_by: id, acknowledged_actor: actor, acknowledged_at: now,
          owner: null, owner_actor: null, claimed_at: null,
        }
      } else {
        if (saved?.owner_actor === actor) return response(dto)
        if (!saved || saved.owner_actor !== null) stale()
        if (claim.run(id, actor, now, siteId, basis).changes !== 1) unavailable()
        expected = { ...saved, owner: id, owner_actor: actor, claimed_at: now }
      }
      if (audit.run(siteId, basis, action, id, actor, now).changes !== 1 ||
          totalChanges.get().count - before !== 2) unavailable()
      const persisted = find.get(siteId, basis)
      if (!matches(persisted, expected) || !matches(findAudit.get(siteId, basis, action), {
        site: siteId, basis, action, actor: id, actor_hash: actor, received_at: now,
      })) unavailable()
      return response(project(current, persisted))
    },
  }
}
