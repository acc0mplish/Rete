import { randomUUID } from 'node:crypto'
import { createFieldRecoveryAuthorization } from './field-recovery.mjs'
import { fail } from './validation.mjs'

const levels = ['observing', 'review', 'priority']
const maxGap = 180_000
const reviewAfter = 900_000
const priorityAfter = 3_600_000
const unavailable = () => fail(503, 'unavailable')
const isHash = value => /^[0-9a-f]{64}$/.test(value)
const isObservationId = value => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)

function timestamp(value) {
  if (typeof value !== 'string' || value.length !== 24) unavailable()
  const time = Date.parse(value)
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) unavailable()
  return time
}

function levelAt(age) {
  if (age >= priorityAfter) return 'priority'
  if (age >= reviewAfter) return 'review'
  return 'observing'
}

export function reconcileQueueEscalation(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS site_review_observation (
      site TEXT PRIMARY KEY,
      basis TEXT NOT NULL,
      since TEXT NOT NULL,
      last_seen TEXT NOT NULL,
      level TEXT NOT NULL CHECK (level IN ('observing', 'review', 'priority')),
      observation_id TEXT NOT NULL UNIQUE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS site_review_escalation_audit (
      site TEXT NOT NULL,
      basis TEXT NOT NULL,
      since TEXT NOT NULL,
      level TEXT NOT NULL CHECK (level IN ('observing', 'review', 'priority')),
      recorded_at TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      observation_id TEXT NOT NULL,
      UNIQUE (observation_id, level)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS site_review_escalation_audit_site_basis
      ON site_review_escalation_audit (site, basis);
  `)
}

export function createQueueEscalation(db) {
  const authorize = createFieldRecoveryAuthorization(db)
  const changes = db.prepare('SELECT total_changes() AS count')
  const readSites = db.prepare('SELECT site FROM site_review_outage')
  const readCurrent = db.prepare('SELECT * FROM site_review_observation')
  const readCurrentForBasis = db.prepare('SELECT * FROM site_review_observation WHERE site = ? AND basis = ?')
  const readLatestRound = db.prepare(`
    SELECT observation_id FROM site_review_escalation_audit
    WHERE site = ? AND basis = ? ORDER BY rowid DESC LIMIT 1
  `)
  const readAudit = db.prepare(`
    SELECT * FROM site_review_escalation_audit WHERE observation_id = ? ORDER BY recorded_at
  `)
  const readRound = db.prepare(`
    SELECT * FROM site_review_escalation_audit WHERE observation_id = ? ORDER BY rowid LIMIT 4
  `)
  const remove = db.prepare('DELETE FROM site_review_observation WHERE site = ?')
  const insert = db.prepare(`
    INSERT INTO site_review_observation (site, basis, since, last_seen, level, observation_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
  const update = db.prepare('UPDATE site_review_observation SET last_seen = ?, level = ? WHERE site = ?')
  const audit = db.prepare(`
    INSERT INTO site_review_escalation_audit (site, basis, since, level, recorded_at, actor_hash, observation_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)

  function validateHistory(row, history) {
    const since = timestamp(row.since)
    if (!isHash(row.basis) || !isObservationId(row.observation_id) ||
        history.length === 0 || history.length > levels.length) unavailable()
    for (const [index, entry] of history.entries()) {
      const recordedAt = timestamp(entry.recorded_at)
      const age = recordedAt - since
      if (entry.site !== row.site || entry.basis !== row.basis || entry.since !== row.since ||
          !isHash(entry.actor_hash) || entry.level !== levels[index] ||
          (index === 0 ? age !== 0 : entry.level !== levelAt(age)) ||
          (entry.level === 'review' && age >= reviewAfter + maxGap) ||
          (entry.level === 'priority' && age >= priorityAfter + maxGap)) {
        unavailable()
      }
    }
  }

  function validateCurrent(row, history) {
    validateHistory(row, history)
    const lastSeen = timestamp(row.last_seen)
    if (row.level !== levelAt(lastSeen - timestamp(row.since)) ||
        history.at(-1).level !== row.level || timestamp(history.at(-1).recorded_at) > lastSeen) {
      unavailable()
    }
  }

  return {
    authorize(scope) {
      const actor = authorize(scope)
      const sites = readSites.all()
      if (sites.length !== scope.allowed.size || sites.some(({ site }) => !scope.allowed.has(site))) {
        fail(503, 'unavailable')
      }
      return actor
    },
    history(site, basis) {
      const current = readCurrentForBasis.get(site, basis)
      const latest = readLatestRound.get(site, basis)
      if (!latest) {
        if (current) unavailable()
        return null
      }
      if (current && current.observation_id !== latest.observation_id) unavailable()
      const history = readRound.all(latest.observation_id)
      if (!history.length) unavailable()
      if (current) validateCurrent(current, history)
      else validateHistory({ site, basis, since: history[0].since, observation_id: latest.observation_id }, history)
      return {
        observedAt: history[0].recorded_at,
        reviewAt: history[1]?.recorded_at ?? null,
        priorityAt: history[2]?.recorded_at ?? null,
      }
    },
    observe(candidates, asOf, actor) {
      const now = timestamp(asOf)
      const before = changes.get().count
      let expectedChanges = 0
      function mutate(statement, ...params) {
        if (statement.run(...params).changes !== 1) unavailable()
        expectedChanges++
      }

      const current = new Map()
      const histories = new Map()
      for (const row of readCurrent.all()) {
        const history = readAudit.all(row.observation_id)
        validateCurrent(row, history)
        current.set(row.site, row)
        histories.set(row.observation_id, history)
        if (!candidates.has(row.site)) mutate(remove, row.site)
      }

      const expected = new Map()
      const projected = new Map()
      for (const [site, basis] of candidates) {
        const prior = current.get(site)
        const gap = prior ? now - timestamp(prior.last_seen) : Infinity
        const continuing = prior?.basis === basis && gap >= 0 && gap <= maxGap
        const since = continuing ? prior.since : asOf
        const observationId = continuing ? prior.observation_id : randomUUID()
        const level = levelAt(now - timestamp(since))
        if (!continuing && prior) mutate(remove, site)
        if (continuing) mutate(update, asOf, level, site)
        else mutate(insert, site, basis, since, asOf, level, observationId)
        if (!continuing || level !== prior.level) {
          mutate(audit, site, basis, since, level, asOf, actor, observationId)
          const entry = { site, basis, since, level, recorded_at: asOf, actor_hash: actor, observation_id: observationId }
          const history = histories.get(observationId) ?? []
          history.push(entry)
          histories.set(observationId, history)
        }
        expected.set(site, { site, basis, since, last_seen: asOf, level, observation_id: observationId })
        projected.set(site, { since, level })
      }

      if (changes.get().count - before !== expectedChanges) unavailable()
      const stored = readCurrent.all()
      if (stored.length !== expected.size || stored.some(row =>
        !matches(row, expected.get(row.site)))) unavailable()
      for (const [observationId, entries] of histories) {
        const persisted = readAudit.all(observationId)
        if (persisted.length !== entries.length ||
            persisted.some((entry, index) => !matches(entry, entries[index]))) unavailable()
      }
      return projected
    },
  }
}

function matches(stored, expected) {
  return expected && Object.entries(expected).every(([key, value]) => stored[key] === value)
}
