// GH-101 / #61, PRD-6 follow-up. Run from the repo root with Node 26:
// node integration/management/tests/fleet-scale.mjs
// Internal development regression for the in-process registry and SQLite.
// The burst includes queue wait through list return. HTTPS is outside its scope.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { arch, cpus, platform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { createRegistry } from '../registry.mjs'

const asOf = Date.parse('2026-01-01T00:00:00Z')
const installed = 1212
const planned = 20
const userCount = 20
const p95LimitMs = 2000
const counts = {
  normal: 1060,
  delayed: 100,
  'long-unreported': 40,
  'never-reported': 12,
  pending: 0,
}

// Seed reporting cohorts oldest first. Both sides of each cutoff occur in the fleet.
const cohorts = [
  { size: 40, ageSeconds: 901, state: 'long-unreported' },
  { size: 50, ageSeconds: 900, state: 'delayed' },
  { size: 50, ageSeconds: 181, state: 'delayed' },
  { size: 1060, ageSeconds: 180, state: 'normal' },
  { size: 12, ageSeconds: null, state: 'never-reported' },
]

function checkPage(page, total, size) {
  assert.deepEqual(page.counts, counts)
  assert.equal(page.planned, planned)
  assert.equal(page.total, total)
  assert.equal(page.items.length, size)
}

async function checkBurst(t, list, members, firstPageIds) {
  const { promise: start, resolve: release } = Promise.withResolvers()
  let startedAt
  const requests = members.map(async member => {
    await start
    const page = list(member)
    return { page, elapsedMs: performance.now() - startedAt }
  })
  // Queue all callers before releasing them. A shared start includes time spent
  // waiting behind earlier synchronous list calls on this event loop.
  startedAt = performance.now()
  release()
  const results = await Promise.allSettled(requests)
  const failures = results.filter(result => result.status === 'rejected')
  const elapsed = results.flatMap(result =>
    result.status === 'fulfilled' ? [result.value.elapsedMs] : [],
  ).sort((left, right) => left - right)
  const p95 = elapsed[Math.ceil(0.95 * elapsed.length) - 1]

  t.diagnostic(`Registry-only burst (HTTPS excluded) | Node ${process.version} | ${platform()} ${arch()} | ${cpus()[0]?.model ?? 'unknown CPU'}`)
  t.diagnostic(`${installed} installed + ${planned} planned | ${members.length} users | ${failures.length}/${members.length} list errors | p95 ${p95?.toFixed(2) ?? 'n/a'} ms (limit ${p95LimitMs} ms, release through list return)`)
  assert.equal(failures.length, 0, failures.map(result => String(result.reason)).join('\n'))
  assert.ok(p95 <= p95LimitMs, `Registry burst p95 ${p95.toFixed(2)} ms exceeds ${p95LimitMs} ms`)

  const revisions = new Set()
  for (const { value: { page } } of results) {
    checkPage(page, installed, 50)
    assert.deepEqual(page.items.map(row => row.id), firstPageIds)
    revisions.add(page.scopeRevision)
  }
  assert.equal(revisions.size, userCount)
}

test('#61 fleet counts, filtered pagination, and queued registry list latency', async t => {
  const members = Array.from({ length: userCount }, (_, index) => ({
    id: `user-${index}`,
    label: `Operator ${index}`,
    role: 'admin',
    issuer: 'https://issuer.example.invalid',
    subject: `subject-${index}`,
    sites: ['lab'],
  }))
  const devices = []
  const idsByState = new Map()
  for (const { size, state } of cohorts) {
    const ids = idsByState.get(state) ?? []
    for (let index = 0; index < size; index++) {
      const number = devices.length + 1
      const id = `pc-${String(number).padStart(4, '0')}`
      devices.push({ id, name: id, site: 'lab', generation: 1, fingerprint: number.toString(16).padStart(64, '0') })
      ids.push(id)
    }
    idsByState.set(state, ids)
  }

  t.mock.timers.enable({ apis: ['Date'], now: asOf - 901_000 })
  const directory = mkdtempSync(join(tmpdir(), 'rete-fleet-scale-'))
  let registry
  try {
    registry = createRegistry({
      db: join(directory, 'fleet.sqlite'),
      organization: { id: 'fleet-scale', label: 'Synthetic fleet' },
      sites: [{ id: 'lab', label: 'Lab' }],
      members,
      devices,
      plannedAssets: Array.from({ length: planned }, (_, index) => ({
        id: `plan-${index}`, name: `Planned ${index}`, site: 'lab',
      })),
    })

    let offset = 0
    for (const { size, ageSeconds } of cohorts) {
      const start = offset
      offset += size
      if (ageSeconds === null) continue
      t.mock.timers.setTime(asOf - ageSeconds * 1000)
      for (const { id, generation, fingerprint } of devices.slice(start, offset)) {
        assert.deepEqual(registry.report(fingerprint, {
          id, generation, sequence: 1, os: 'linux', version: '1.0.0',
        }), { accepted: true })
      }
    }
    t.mock.timers.setTime(asOf)

    const list = (member, params) => registry.list(member, new URLSearchParams(params))
    const [operator] = members
    const unfiltered = list(operator)
    checkPage(unfiltered, installed, 50)
    assert.equal(unfiltered.asOf, new Date(asOf).toISOString())
    const firstPageIds = devices.slice(0, 50).map(device => device.id)
    assert.deepEqual(unfiltered.items.map(row => row.id), firstPageIds)

    for (const [status, total] of Object.entries(counts)) {
      const first = list(operator, { status })
      checkPage(first, total, Math.min(total, 50))
      const ids = idsByState.get(status) ?? []
      assert.deepEqual(first.items.map(row => row.id), ids.slice(0, 50))
      assert.ok(first.items.every(row => row.reportState === status))
      if (status !== 'delayed') continue

      assert.ok(first.nextCursor)
      const second = list(operator, { status, cursor: first.nextCursor })
      checkPage(second, 100, 50)
      assert.deepEqual(second.items.map(row => row.id), ids.slice(50))
      assert.ok(second.items.every(row => row.reportState === status))
      assert.equal(second.asOf, first.asOf)
      assert.equal(second.nextCursor, null)
    }

    await checkBurst(t, list, members, firstPageIds)
  } finally {
    try {
      registry?.close()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }
})
