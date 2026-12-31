import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLiveSoftware } from './registry/software-live.mjs'

let sqliteModule = null
try {
  sqliteModule = await import('node:sqlite')
} catch {
  sqliteModule = null
}
const DatabaseSync = sqliteModule?.DatabaseSync ?? null

const HOUR = 60 * 60 * 1000
const MAX_OBSERVED_AT = 8_640_000_000_000_000

function createFallbackDb() {
  const rows = new Map()
  const key = (binding, consentRevision) => `${binding}\u0000${consentRevision}`
  return {
    exec() {},
    prepare(sql) {
      if (sql.startsWith('SELECT')) {
        return {
          get(binding, consentRevision) {
            const row = rows.get(key(binding, consentRevision))
            return row === undefined ? undefined : { ...row }
          },
        }
      }
      if (sql.startsWith('INSERT')) {
        return {
          run(binding, consentRevision, deviceId, generation, sequence, observedAt, products) {
            rows.set(key(binding, consentRevision), {
              binding,
              consent_revision: consentRevision,
              device_id: deviceId,
              generation,
              sequence,
              observed_at: observedAt,
              products,
            })
          },
        }
      }
      throw new Error(`unexpected SQL in fallback database: ${sql}`)
    },
  }
}

function openDb() {
  return DatabaseSync ? new DatabaseSync(':memory:') : createFallbackDb()
}

function transactionFor(db) {
  if (!DatabaseSync) return fn => fn()
  return fn => {
    db.exec('BEGIN')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}

const basePolicy = () => ({
  organizationId: 'org-1',
  consentRevision: 2,
  devices: [{ id: 'dev-a', generation: 3 }, { id: 'dev-b', generation: 1 }],
  products: [
    { productId: 'app-one', approvedVersions: ['1.2.0'] },
    { productId: 'app-two', approvedVersions: [] },
  ],
})

const deviceRow = (overrides = {}) => ({
  id: 'dev-a',
  generation: 3,
  binding: 'bind-a',
  site: 'site-1',
  report_suspended: 0,
  ...overrides,
})

const reportBody = (overrides = {}) => ({
  id: 'dev-a',
  generation: 3,
  sequence: 10,
  observedAt: Date.now(),
  consentRevision: 2,
  products: [{ productId: 'app-one', version: '1.2.0' }],
  ...overrides,
})

function setup(t, options = {}) {
  const {
    policy,
    bindings = {},
    devices,
    allowed = new Set(['site-1', 'site-2']),
    admin = true,
    reader,
  } = options
  const dir = mkdtempSync(join(tmpdir(), 'rete-software-live-'))
  const policyPath = join(dir, 'software-policy.json')
  const previousPolicy = process.env.RETE_SOFTWARE_POLICY
  if (policy !== undefined) {
    writeFileSync(policyPath, typeof policy === 'string' ? policy : JSON.stringify(policy))
  }
  process.env.RETE_SOFTWARE_POLICY = policyPath
  const db = openDb()
  const state = {
    admin,
    allowed,
    devices: devices ?? Object.values(bindings),
    reader: reader ?? (allowedSites => state.devices.filter(
      device => allowedSites instanceof Set && allowedSites.has(device.site))),
  }
  const readCalls = []
  const live = createLiveSoftware({
    db,
    organizationId: 'org-1',
    requireReportBinding(fingerprint, { id, generation }) {
      const row = bindings[fingerprint]
      if (!row || row.id !== id || row.generation !== generation) {
        throw Object.assign(new Error('report-binding-mismatch'), {
          status: 403,
          code: 'report-binding-mismatch',
        })
      }
      return row
    },
    scope() {
      return { admin: state.admin, allowed: state.allowed }
    },
    readScopedDevices(allowedSites) {
      readCalls.push(allowedSites)
      return state.reader(allowedSites)
    },
    transact: transactionFor(db),
  })
  t.after(() => {
    if (previousPolicy === undefined) delete process.env.RETE_SOFTWARE_POLICY
    else process.env.RETE_SOFTWARE_POLICY = previousPolicy
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    db,
    live,
    policyPath,
    bindings,
    readCalls,
    state,
    writePolicy(value) {
      writeFileSync(policyPath, typeof value === 'string' ? value : JSON.stringify(value))
    },
  }
}

function expectFail(fn, status, code) {
  assert.throws(fn, error => {
    assert.equal(error.status, status)
    if (code !== undefined) assert.equal(error.code, code)
    return true
  })
}

function itemFor(result, id) {
  const item = result.items.find(entry => entry.id === id)
  assert.ok(item, `expected item for ${id}`)
  return item
}

test('live lists allowed site devices as unreported without fabricating observations', t => {
  const rowA = deviceRow()
  const rowB = deviceRow({ id: 'dev-b', generation: 1, binding: 'bind-b', site: 'site-2' })
  const allowed = new Set(['site-1', 'site-2'])
  const h = setup(t, { policy: basePolicy(), bindings: { 'fp-a': rowA }, devices: [rowA, rowB], allowed })

  const result = h.live.softwareLive({ id: 'admin-1' })
  assert.deepEqual(result, {
    items: [
      { id: 'dev-a', generation: 3, status: 'unreported', observedAt: null, products: [] },
      { id: 'dev-b', generation: 1, status: 'unreported', observedAt: null, products: [] },
    ],
  })
  assert.equal(h.readCalls.length, 1)
  assert.equal(h.readCalls[0], allowed)
})

test('report persists a sample and live projects approved and update-required patches', t => {
  const rowA = deviceRow()
  const rowB = deviceRow({ id: 'dev-b', generation: 1, binding: 'bind-b', site: 'site-2' })
  const h = setup(t, { policy: basePolicy(), bindings: { 'fp-a': rowA }, devices: [rowA, rowB] })

  const observedAt = Date.now() - 5_000
  const accepted = h.live.softwareReport('fp-a', reportBody({
    sequence: 4,
    observedAt,
    products: [
      { productId: 'app-one', version: '1.2.0' },
      { productId: 'app-two', version: '9.9.9' },
    ],
  }))
  assert.deepEqual(accepted, {
    id: 'dev-a',
    generation: 3,
    sequence: 4,
    observedAt,
    consentRevision: 2,
  })

  const result = h.live.softwareLive({ id: 'admin-1' })
  assert.deepEqual(itemFor(result, 'dev-a'), {
    id: 'dev-a',
    generation: 3,
    status: 'reported',
    observedAt,
    products: [
      { productId: 'app-one', version: '1.2.0', patch: 'approved' },
      { productId: 'app-two', version: '9.9.9', patch: 'update-required' },
    ],
  })
  assert.deepEqual(itemFor(result, 'dev-b'), {
    id: 'dev-b',
    generation: 1,
    status: 'unreported',
    observedAt: null,
    products: [],
  })
})

test('report accepts an empty product list', t => {
  const rowA = deviceRow()
  const h = setup(t, { policy: basePolicy(), bindings: { 'fp-a': rowA }, allowed: new Set(['site-1']) })
  h.live.softwareReport('fp-a', reportBody({ products: [] }))
  const item = itemFor(h.live.softwareLive({}), 'dev-a')
  assert.equal(item.status, 'reported')
  assert.deepEqual(item.products, [])
})

test('observations older than 24 hours are stale while fresh ones are reported', t => {
  const rowA = deviceRow()
  const rowB = deviceRow({ id: 'dev-b', generation: 1, binding: 'bind-b', site: 'site-2' })
  const h = setup(t, { policy: basePolicy(), bindings: { 'fp-a': rowA, 'fp-b': rowB } })

  const fresh = Date.now() - (24 * HOUR - 60_000)
  const stale = Date.now() - (24 * HOUR + 60_000)
  h.live.softwareReport('fp-a', reportBody({ observedAt: fresh }))
  h.live.softwareReport('fp-b', reportBody({
    id: 'dev-b',
    generation: 1,
    sequence: 1,
    observedAt: stale,
    products: [],
  }))

  const result = h.live.softwareLive({})
  assert.equal(itemFor(result, 'dev-a').status, 'reported')
  assert.equal(itemFor(result, 'dev-a').observedAt, fresh)
  assert.equal(itemFor(result, 'dev-b').status, 'stale')
  assert.equal(itemFor(result, 'dev-b').observedAt, stale)
})

test('suspended devices are reported as suspended and reject new reports', t => {
  const rowA = deviceRow({ report_suspended: 1 })
  const h = setup(t, { policy: basePolicy(), bindings: { 'fp-a': rowA }, allowed: new Set(['site-1']) })

  assert.deepEqual(itemFor(h.live.softwareLive({}), 'dev-a'), {
    id: 'dev-a',
    generation: 3,
    status: 'suspended',
    observedAt: null,
    products: [],
  })
  expectFail(() => h.live.softwareReport('fp-a', reportBody()), 409, 'software-report-suspended')

  rowA.report_suspended = false
  const observedAt = Date.now() - 2_000
  h.live.softwareReport('fp-a', reportBody({ observedAt }))

  rowA.report_suspended = 1
  const suspended = itemFor(h.live.softwareLive({}), 'dev-a')
  assert.equal(suspended.status, 'suspended')
  assert.equal(suspended.observedAt, observedAt)
  assert.deepEqual(suspended.products, [{ productId: 'app-one', version: '1.2.0', patch: 'approved' }])
  expectFail(() => h.live.softwareReport('fp-a', reportBody({ sequence: 20 })), 409, 'software-report-suspended')
})

test('report rejects malformed and out-of-bounds bodies without persisting anything', t => {
  const rowA = deviceRow()
  const h = setup(t, { policy: basePolicy(), bindings: { 'fp-a': rowA }, allowed: new Set(['site-1']) })
  const valid = reportBody()
  const without = key => {
    const copy = { ...valid }
    delete copy[key]
    return copy
  }
  const manyProducts = Array.from({ length: 65 }, (_, index) => ({
    productId: `app-${index}`,
    version: '1.2.0',
  }))
  const badBodies = [
    null,
    undefined,
    'report',
    [],
    {},
    { ...valid, extra: true },
    without('observedAt'),
    without('products'),
    { ...valid, id: 'bad id!' },
    { ...valid, id: '' },
    { ...valid, generation: 0 },
    { ...valid, generation: 3.5 },
    { ...valid, sequence: 0 },
    { ...valid, sequence: -2 },
    { ...valid, sequence: 1.5 },
    { ...valid, sequence: '10' },
    { ...valid, observedAt: -1 },
    { ...valid, observedAt: 1.5 },
    { ...valid, observedAt: MAX_OBSERVED_AT + 1 },
    { ...valid, consentRevision: 0 },
    { ...valid, consentRevision: '2' },
    { ...valid, products: 'none' },
    { ...valid, products: [{ productId: 'app-one', version: '1.2.0', extra: true }] },
    { ...valid, products: [{ productId: 'app-one' }] },
    { ...valid, products: [{ productId: 'app-one', version: '1.2.0' }, { productId: 'app-one', version: '1.2.1' }] },
    { ...valid, products: [{ productId: 'app-one', version: 'v1.2.0' }] },
    { ...valid, products: [{ productId: 'app-one', version: '1..2' }] },
    { ...valid, products: [{ productId: 'app-one', version: '01.2.0' }] },
    { ...valid, products: [{ productId: 'app-one', version: '1.2.3.4.5' }] },
    { ...valid, products: [{ productId: 'bad id', version: '1.2.0' }] },
    { ...valid, products: manyProducts },
  ]
  for (const body of badBodies) {
    expectFail(() => h.live.softwareReport('fp-a', body), 400, 'invalid-software-report')
  }
  assert.equal(itemFor(h.live.softwareLive({}), 'dev-a').status, 'unreported')
})

test('report enforces policy consent revision, device enrollment, product allowlist and binding', t => {
  const rowA = deviceRow()
  const rowB = deviceRow({ id: 'dev-b', generation: 1, binding: 'bind-b', site: 'site-2' })
  const rowA4 = deviceRow({ id: 'dev-a', generation: 4, binding: 'bind-a4' })
  const policy = basePolicy()
  policy.devices = [{ id: 'dev-a', generation: 3 }]
  const h = setup(t, {
    policy,
    bindings: { 'fp-a': rowA, 'fp-b': rowB, 'fp-a4': rowA4 },
    devices: [rowA, rowB],
  })

  expectFail(() => h.live.softwareReport('fp-a', reportBody({ consentRevision: 3 })),
    409, 'software-consent-mismatch')
  expectFail(() => h.live.softwareReport('fp-b', reportBody({ id: 'dev-b', generation: 1 })),
    403, 'software-report-not-enrolled')
  expectFail(() => h.live.softwareReport('fp-a4', reportBody({ generation: 4 })),
    403, 'software-report-not-enrolled')
  expectFail(() => h.live.softwareReport('fp-a', reportBody({
    products: [{ productId: 'app-three', version: '1.0.0' }],
  })), 400, 'software-product-not-allowed')
  expectFail(() => h.live.softwareReport('fp-unknown', reportBody()),
    403, 'report-binding-mismatch')

  const result = h.live.softwareLive({})
  assert.equal(itemFor(result, 'dev-a').status, 'unreported')
  assert.equal(itemFor(result, 'dev-b').status, 'unreported')
})

test('absent policy fails closed with 404 for both live and report', t => {
  const rowA = deviceRow()
  const h = setup(t, { policy: undefined, bindings: { 'fp-a': rowA }, allowed: new Set(['site-1']) })
  expectFail(() => h.live.softwareLive({}), 404, 'software-policy-unavailable')
  expectFail(() => h.live.softwareReport('fp-a', reportBody()), 404, 'software-policy-unavailable')
  assert.equal(h.readCalls.length, 0)

  const previous = process.env.RETE_SOFTWARE_POLICY
  delete process.env.RETE_SOFTWARE_POLICY
  try {
    expectFail(() => h.live.softwareLive({}), 404, 'software-policy-unavailable')
    expectFail(() => h.live.softwareReport('fp-a', reportBody()), 404, 'software-policy-unavailable')
  } finally {
    process.env.RETE_SOFTWARE_POLICY = previous
  }
})

test('malformed or mismatched policy fails closed with 404', t => {
  const rowA = deviceRow()
  const h = setup(t, { policy: basePolicy(), bindings: { 'fp-a': rowA }, allowed: new Set(['site-1']) })
  const policy = basePolicy()
  const malformed = [
    '{not json',
    'null',
    '[]',
    JSON.stringify({ ...policy, extra: true }),
    JSON.stringify({ ...policy, organizationId: 7 }),
    JSON.stringify({ ...policy, consentRevision: 0 }),
    JSON.stringify({ ...policy, consentRevision: 2.5 }),
    JSON.stringify({ ...policy, devices: 'none' }),
    JSON.stringify({ ...policy, devices: [{ id: 'dev-a', generation: 3, extra: 1 }] }),
    JSON.stringify({ ...policy, devices: [{ id: 'dev-a', generation: 0 }] }),
    JSON.stringify({ ...policy, devices: [{ id: 'dev-a', generation: 3 }, { id: 'dev-a', generation: 4 }] }),
    JSON.stringify({ ...policy, devices: Array.from({ length: 4097 }, (_, i) => ({ id: `dev-${i}`, generation: 1 })) }),
    JSON.stringify({ ...policy, products: [{ productId: 'app-one' }] }),
    JSON.stringify({ ...policy, products: [{ productId: 'app-one', approvedVersions: '1.2.0' }] }),
    JSON.stringify({ ...policy, products: [{ productId: 'app-one', approvedVersions: ['v1.2.0'] }] }),
    JSON.stringify({ ...policy, products: [{ productId: 'app-one', approvedVersions: ['1..2'] }] }),
    JSON.stringify({ ...policy, products: [{ productId: 'app-one', approvedVersions: ['1.2.0', '1.2.0'] }] }),
    JSON.stringify({ ...policy, products: [{ productId: 'app-one', approvedVersions: ['1.2.0'] }, { productId: 'app-one', approvedVersions: [] }] }),
    JSON.stringify({
      ...policy,
      products: Array.from({ length: 65 }, (_, i) => ({ productId: `app-${i}`, approvedVersions: [] })),
    }),
  ]
  for (const source of malformed) {
    h.writePolicy(source)
    expectFail(() => h.live.softwareLive({}), 404, 'software-policy-invalid')
    expectFail(() => h.live.softwareReport('fp-a', reportBody()), 404, 'software-policy-invalid')
  }
  h.writePolicy({ ...basePolicy(), organizationId: 'org-2' })
  expectFail(() => h.live.softwareLive({}), 404, 'software-policy-organization-mismatch')
  expectFail(() => h.live.softwareReport('fp-a', reportBody()), 404, 'software-policy-organization-mismatch')
})

test('policy is re-read on every use and missing file fails closed', t => {
  const rowA = deviceRow()
  const h = setup(t, { policy: basePolicy(), bindings: { 'fp-a': rowA }, allowed: new Set(['site-1']) })

  h.live.softwareReport('fp-a', reportBody({
    sequence: 1,
    products: [{ productId: 'app-one', version: '2.0.0' }],
  }))
  assert.equal(itemFor(h.live.softwareLive({}), 'dev-a').products[0].patch, 'update-required')

  const updated = basePolicy()
  updated.products[0].approvedVersions = ['1.2.0', '2.0.0']
  h.writePolicy(updated)
  assert.equal(itemFor(h.live.softwareLive({}), 'dev-a').products[0].patch, 'approved')

  const narrowed = basePolicy()
  narrowed.products = [{ productId: 'app-one', approvedVersions: ['1.2.0'] }]
  h.writePolicy(narrowed)
  expectFail(() => h.live.softwareReport('fp-a', reportBody({
    sequence: 2,
    products: [{ productId: 'app-two', version: '9.9.9' }],
  })), 400, 'software-product-not-allowed')

  const accepted = h.live.softwareReport('fp-a', reportBody({
    sequence: 2,
    products: [{ productId: 'app-one', version: '1.2.0' }],
  }))
  assert.equal(accepted.sequence, 2)
  assert.equal(itemFor(h.live.softwareLive({}), 'dev-a').products[0].patch, 'approved')

  const expanded = basePolicy()
  expanded.products[0].approvedVersions = ['1.2.0', '2.0.0']
  h.writePolicy(expanded)
  const nextAccepted = h.live.softwareReport('fp-a', reportBody({
    sequence: 3,
    products: [{ productId: 'app-one', version: '2.0.0' }],
  }))
  assert.equal(nextAccepted.sequence, 3)
  assert.equal(itemFor(h.live.softwareLive({}), 'dev-a').products[0].patch, 'approved')

  rmSync(h.policyPath)
  expectFail(() => h.live.softwareLive({}), 404, 'software-policy-unavailable')
  expectFail(() => h.live.softwareReport('fp-a', reportBody({ sequence: 4 })), 404, 'software-policy-unavailable')
})

test('sequence increases strictly and observedAt never moves backwards per binding', t => {
  const rowA = deviceRow()
  const h = setup(t, { policy: basePolicy(), bindings: { 'fp-a': rowA }, allowed: new Set(['site-1']) })
  const base = Date.now() - 5_000

  h.live.softwareReport('fp-a', reportBody({ sequence: 10, observedAt: base }))
  expectFail(() => h.live.softwareReport('fp-a', reportBody({ sequence: 10, observedAt: base })),
    409, 'software-sequence-not-monotonic')
  expectFail(() => h.live.softwareReport('fp-a', reportBody({ sequence: 9, observedAt: base + 10 })),
    409, 'software-sequence-not-monotonic')
  expectFail(() => h.live.softwareReport('fp-a', reportBody({ sequence: 11, observedAt: base - 1 })),
    409, 'software-timestamp-not-monotonic')

  const kept = itemFor(h.live.softwareLive({}), 'dev-a')
  assert.equal(kept.observedAt, base)

  h.live.softwareReport('fp-a', reportBody({ sequence: 11, observedAt: base }))
  h.live.softwareReport('fp-a', reportBody({
    sequence: 12,
    observedAt: base + 1_000,
    products: [{ productId: 'app-two', version: '3.0.0' }],
  }))
  const latest = itemFor(h.live.softwareLive({}), 'dev-a')
  assert.equal(latest.observedAt, base + 1_000)
  assert.deepEqual(latest.products, [{ productId: 'app-two', version: '3.0.0', patch: 'update-required' }])
})

test('samples are isolated per consent revision', t => {
  const rowA = deviceRow()
  const h = setup(t, { policy: basePolicy(), bindings: { 'fp-a': rowA }, allowed: new Set(['site-1']) })
  const observedAt = Date.now() - 30_000

  h.live.softwareReport('fp-a', reportBody({ sequence: 7, observedAt }))
  assert.equal(itemFor(h.live.softwareLive({}), 'dev-a').observedAt, observedAt)

  const revised = basePolicy()
  revised.consentRevision = 3
  h.writePolicy(revised)
  assert.deepEqual(itemFor(h.live.softwareLive({}), 'dev-a'), {
    id: 'dev-a',
    generation: 3,
    status: 'unreported',
    observedAt: null,
    products: [],
  })
  expectFail(() => h.live.softwareReport('fp-a', reportBody({ sequence: 8, observedAt })),
    409, 'software-consent-mismatch')

  const newer = observedAt - 10_000
  h.live.softwareReport('fp-a', reportBody({
    sequence: 1,
    observedAt: newer,
    consentRevision: 3,
  }))
  const current = itemFor(h.live.softwareLive({}), 'dev-a')
  assert.equal(current.status, 'reported')
  assert.equal(current.observedAt, newer)

  h.writePolicy(basePolicy())
  const older = itemFor(h.live.softwareLive({}), 'dev-a')
  assert.equal(older.observedAt, observedAt)
})

test('policy product removal classifies stored observations as unknown', t => {
  const rowA = deviceRow()
  const h = setup(t, { policy: basePolicy(), bindings: { 'fp-a': rowA }, allowed: new Set(['site-1']) })
  const observedAt = Date.now() - 1_000
  h.live.softwareReport('fp-a', reportBody({
    observedAt,
    products: [
      { productId: 'app-one', version: '1.2.0' },
      { productId: 'app-two', version: '9.9.9' },
    ],
  }))

  const narrowed = basePolicy()
  narrowed.products = [{ productId: 'app-one', approvedVersions: ['1.2.0'] }]
  h.writePolicy(narrowed)

  const item = itemFor(h.live.softwareLive({}), 'dev-a')
  assert.equal(item.status, 'reported')
  assert.deepEqual(item.products, [
    { productId: 'app-one', version: '1.2.0', patch: 'approved' },
    { productId: 'app-two', version: '9.9.9', patch: 'unknown' },
  ])
})

test('live never exposes devices outside the allowed scope', t => {
  const rowA = deviceRow()
  const rowB = deviceRow({ id: 'dev-b', generation: 1, binding: 'bind-b', site: 'site-2' })
  const allowed = new Set(['site-1'])
  const h = setup(t, {
    policy: basePolicy(),
    bindings: { 'fp-a': rowA, 'fp-b': rowB },
    devices: [rowA, rowB],
    allowed,
    reader: () => [rowA, rowB],
  })

  const scoped = h.live.softwareLive({ id: 'admin-1' })
  assert.deepEqual(scoped.items.map(item => item.id), ['dev-a'])
  assert.equal(h.readCalls.length, 1)

  h.state.allowed = new Set()
  assert.deepEqual(h.live.softwareLive({}), { items: [] })

  h.state.allowed = null
  assert.deepEqual(h.live.softwareLive({}), { items: [] })

  h.state.allowed = allowed
  h.state.reader = () => [
    rowA,
    { ...rowA, binding: '' },
    { ...rowA, site: 'site-3' },
    null,
    { ...rowA, id: 'dev-c', site: 'site-1' },
    rowA,
  ]
  const filtered = h.live.softwareLive({})
  assert.deepEqual(filtered.items.map(item => item.id), ['dev-a', 'dev-c'])

  h.state.admin = false
  const callsBefore = h.readCalls.length
  expectFail(() => h.live.softwareLive({}), 403, 'software-live-admin-required')
  assert.equal(h.readCalls.length, callsBefore)
})

test('samples persist in the shared database across instances', t => {
  const rowA = deviceRow()
  const h = setup(t, { policy: basePolicy(), bindings: { 'fp-a': rowA }, allowed: new Set(['site-1']) })
  const observedAt = Date.now() - 3_000
  h.live.softwareReport('fp-a', reportBody({ sequence: 1, observedAt }))
  h.live.softwareReport('fp-a', reportBody({ sequence: 2, observedAt: observedAt + 1 }))

  if (DatabaseSync) {
    const stored = h.db.prepare('SELECT COUNT(*) AS count FROM software_live_samples').get()
    assert.equal(stored.count, 1)
  }

  const second = createLiveSoftware({
    db: h.db,
    organizationId: 'org-1',
    requireReportBinding() {
      return rowA
    },
    scope() {
      return { admin: true, allowed: new Set(['site-1']) }
    },
    readScopedDevices() {
      return [rowA]
    },
    transact: transactionFor(h.db),
  })
  const item = itemFor(second.softwareLive({}), 'dev-a')
  assert.equal(item.status, 'reported')
  assert.equal(item.observedAt, observedAt + 1)
})

test('a generation change under the same binding ignores the older generation sample', t => {
  const rowA = deviceRow()
  const firstPolicy = basePolicy()
  firstPolicy.devices = [{ id: 'dev-a', generation: 3 }]
  const h = setup(t, { policy: firstPolicy, bindings: { 'fp-a': rowA }, allowed: new Set(['site-1']) })
  const base = Date.now() - 5_000

  h.live.softwareReport('fp-a', reportBody({ sequence: 50, observedAt: base }))
  assert.equal(itemFor(h.live.softwareLive({}), 'dev-a').observedAt, base)

  const nextPolicy = basePolicy()
  nextPolicy.devices = [{ id: 'dev-a', generation: 4 }]
  h.writePolicy(nextPolicy)
  rowA.generation = 4
  assert.deepEqual(itemFor(h.live.softwareLive({}), 'dev-a'), {
    id: 'dev-a',
    generation: 4,
    status: 'unreported',
    observedAt: null,
    products: [],
  })

  const newer = base - 1_000
  h.live.softwareReport('fp-a', reportBody({ generation: 4, sequence: 1, observedAt: newer }))
  const item = itemFor(h.live.softwareLive({}), 'dev-a')
  assert.equal(item.generation, 4)
  assert.equal(item.status, 'reported')
  assert.equal(item.observedAt, newer)
})
