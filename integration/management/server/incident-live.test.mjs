import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, test } from 'node:test'
import { createOutbox } from '../registry/incident-outbox.mjs'
import { readIncidentDeliveries } from './incident-live.mjs'

const previous = process.env.RETE_INCIDENT_DB

afterEach(() => {
  if (previous === undefined) delete process.env.RETE_INCIDENT_DB
  else process.env.RETE_INCIDENT_DB = previous
})

function session({
  organization = 'org-a', permission = true, role = 'admin', sites = ['site-1'],
} = {}) {
  return {
    organization: { id: organization },
    permissions: { organization: permission },
    principal: { role },
    scope: { sites: sites.map(id => ({ id })) },
  }
}

function withWorkflow(callback) {
  const directory = mkdtempSync(join(tmpdir(), 'incident-live-'))
  const path = join(directory, 'workflow.db')
  process.env.RETE_INCIDENT_DB = path
  let db
  try {
    db = new DatabaseSync(path)
    createOutbox(db)
    callback(db, path)
  } finally {
    try {
      db?.close()
    } catch {
      // Already closed by the test.
    }
    rmSync(directory, { recursive: true, force: true })
  }
}

function addIncident(db, {
  organization = 'org-a', id, site = 'site-1', source = 'api', deviceId = null,
  openedAt, state = 'open', assignee = null,
}) {
  db.prepare(`
    INSERT INTO workflow_incidents
      (organization, id, site, source, deviceId, openedAt, state, assignee)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(organization, id, site, source, deviceId, openedAt, state, assignee)
}

function addAttempt(db, {
  organization = 'org-a', id, route = 'primary', attempt = 1, at, status = 'delivered',
}) {
  db.prepare(`
    INSERT INTO workflow_attempts (organization, id, route, attempt, at, status)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(organization, id, route, attempt, at, status)
}

test('returns 404 when no workflow database is configured or present', () => {
  delete process.env.RETE_INCIDENT_DB
  assert.throws(() => readIncidentDeliveries(session()), error => error.status === 404)

  process.env.RETE_INCIDENT_DB = join(tmpdir(), `incident-live-missing-${process.pid}-${Date.now()}.db`)
  assert.throws(() => readIncidentDeliveries(session()), error => error.status === 404)
})

test('authorizes administrators only before reading the database', () => {
  delete process.env.RETE_INCIDENT_DB
  const forbidden = [
    session({ role: 'member' }),
    session({ permission: 'org-a' }),
    session({ permission: 'org-b' }),
    session({ permission: { id: 'org-a' } }),
    session({ permission: { organization: true } }),
    session({ permission: false }),
    session({ permission: 1 }),
    session({ permission: null }),
    { ...session(), permissions: { organization: undefined } },
    { ...session(), permissions: {} },
    { ...session(), permissions: undefined },
    { ...session(), scope: {} },
    { ...session(), scope: { sites: [{ id: '' }] } },
    { ...session(), scope: { sites: ['site-1'] } },
    { ...session(), organization: {} },
  ]
  for (const value of forbidden) {
    assert.throws(() => readIncidentDeliveries(value), error => error.status === 403)
  }

  process.env.RETE_INCIDENT_DB = join(tmpdir(), `incident-live-forbidden-${process.pid}-${Date.now()}.db`)
  assert.throws(() => readIncidentDeliveries(session({ role: 'member' })), error => error.status === 403)
})

test('returns scoped incidents with outbox ordering and retry/recovery attempts only', () => {
  withWorkflow(db => {
    const outbox = createOutbox(db)

    addIncident(db, {
      id: 'retry', site: 'site-1', deviceId: 'device-secret', source: 'device', openedAt: 1000,
      state: 'open', assignee: 'owner-a',
    })
    const retry = { organization: 'org-a', id: 'retry', openedAt: 1000, source: 'device' }
    const first = outbox.claim(retry, 1000, true)
    assert.deepEqual(first, { id: 'retry', source: 'device', route: 'primary', attempt: 1 })
    outbox.complete(retry, first, 'failed')
    const second = outbox.claim(retry, 31_000, true)
    assert.deepEqual(second, { id: 'retry', source: 'device', route: 'primary', attempt: 2 })
    outbox.complete(retry, second, 'delivered')
    db.prepare(`
      UPDATE workflow_incidents SET state = 'acknowledged'
      WHERE organization = ? AND id = ?
    `).run('org-a', 'retry')

    addIncident(db, { id: 'recovered', site: 'site-2', openedAt: 0 })
    const recovered = { organization: 'org-a', id: 'recovered', openedAt: 0, source: 'api' }
    const pending = outbox.claim(recovered, 0, true)
    assert.equal(pending.attempt, 1)
    const fallback = outbox.claim(recovered, 60_000, true)
    assert.deepEqual(fallback, { id: 'recovered', source: 'api', route: 'fallback', attempt: 1 })
    outbox.complete(recovered, fallback, 'delivered')

    // Equal timestamps must preserve insertion order, matching incident-outbox history.
    addIncident(db, { id: 'tie', site: 'site-1', openedAt: 2000 })
    addAttempt(db, { id: 'tie', route: 'primary', attempt: 1, at: 5000, status: 'delivered' })
    addAttempt(db, { id: 'tie', route: 'fallback', attempt: 1, at: 5000, status: 'failed' })

    addIncident(db, { id: 'other-site', site: 'site-2', openedAt: 3000 })
    addAttempt(db, { id: 'other-site', at: 3000, status: 'delivered' })
    addIncident(db, {
      id: 'other-org', organization: 'org-b', site: 'site-1', openedAt: 4000,
    })
    addAttempt(db, {
      organization: 'org-b', id: 'other-org', at: 4000, status: 'delivered',
    })
    addIncident(db, { id: 'shared', site: 'site-1', openedAt: 2500 })
    addAttempt(db, { id: 'shared', at: 2500, status: 'delivered' })
    addIncident(db, {
      id: 'shared', organization: 'org-b', site: 'site-1', openedAt: 2600,
    })
    addAttempt(db, {
      organization: 'org-b', id: 'shared', at: 2600, status: 'failed',
    })

    const result = readIncidentDeliveries(session({ sites: ['site-1', 'site-1'] }))
    assert.deepEqual(result, {
      items: [
        {
          id: 'retry', source: 'device', state: 'acknowledged', assignee: 'owner-a',
          openedAt: 1000,
          attempts: [
            { route: 'primary', attempt: 1, at: 1000, status: 'failed' },
            { route: 'primary', attempt: 2, at: 31_000, status: 'delivered' },
          ],
        },
        {
          id: 'tie', source: 'api', state: 'open', assignee: null, openedAt: 2000,
          attempts: [
            { route: 'primary', attempt: 1, at: 5000, status: 'delivered' },
            { route: 'fallback', attempt: 1, at: 5000, status: 'failed' },
          ],
        },
        {
          id: 'shared', source: 'api', state: 'open', assignee: null, openedAt: 2500,
          attempts: [{ route: 'primary', attempt: 1, at: 2500, status: 'delivered' }],
        },
      ],
    })
    assert.deepEqual(result.items[0].attempts.slice(0, 1), outbox.history('org-a', 'retry').slice(0, 1))
    const serialized = JSON.stringify(result)
    assert.equal(serialized.includes('device-secret'), false)
    assert.equal(serialized.includes('organization'), false)
    assert.equal(serialized.includes('site'), false)
    assert.equal(serialized.includes('deviceId'), false)

    const twoSites = readIncidentDeliveries(session({ sites: ['site-1', 'site-2'] }))
    assert.deepEqual(twoSites.items.map(item => item.id), ['recovered', 'retry', 'tie', 'shared', 'other-site'])
    assert.deepEqual(twoSites.items[0].attempts, [
      { route: 'primary', attempt: 1, at: 0, status: 'unknown' },
      { route: 'fallback', attempt: 1, at: 60_000, status: 'delivered' },
    ])
    assert.deepEqual(twoSites.items[0].attempts, outbox.history('org-a', 'recovered'))
  })
})

test('limits to the latest 50 incidents after applying organization and site scope', () => {
  withWorkflow(db => {
    for (let index = 0; index < 55; index += 1) {
      addIncident(db, { id: `scoped-${String(index).padStart(2, '0')}`, openedAt: index })
      addAttempt(db, { id: `scoped-${String(index).padStart(2, '0')}`, at: index })
    }
    for (let index = 0; index < 10; index += 1) {
      addIncident(db, { id: `outside-${index}`, site: 'site-2', openedAt: 1000 + index })
      addAttempt(db, { id: `outside-${index}`, at: 1000 + index })
    }

    const result = readIncidentDeliveries(session())
    assert.equal(result.items.length, 50)
    assert.deepEqual(
      result.items.map(item => item.id),
      Array.from({ length: 50 }, (_, index) => `scoped-${String(index + 5).padStart(2, '0')}`),
    )
    assert.deepEqual(
      result.items.map(item => item.openedAt),
      Array.from({ length: 50 }, (_, index) => index + 5),
    )
  })
})
