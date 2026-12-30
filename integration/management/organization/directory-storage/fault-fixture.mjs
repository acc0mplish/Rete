import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openStoredDirectory } from './index.mjs'

const organizationId = 'synthetic-org'
export const issuer = 'https://issuer.synthetic.invalid'
const subject = 'synthetic-subject'
export const identity = { issuer, subject }
export const active = { subject, active: true }
export const start = 1_800_000_000_000
export const maxAge = 300_000
export const q = name => `"${String(name).replaceAll('"', '""')}"`
export const account = (overrides = {}) => ({
  organizationId, id: 'synthetic-member', issuer, subject, label: 'Synthetic Member',
  role: 'viewer', source: 'oidc', enabled: true,
  permissions: ['member.read', 'device.read'], sites: ['Synthetic Site'], groups: ['synthetic-group'],
  ...overrides,
})
export const batch = (at, records = [active], overrides = {}) =>
  ({ organizationId, issuer, at, records, ...overrides })

export function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rete-directory-storage-'))
  const filename = join(dir, 'directory.sqlite')
  const connections = new Set()
  const clock = { now: start }
  t.after(() => { for (const db of connections) if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true }) })
  const connect = (file = filename) => {
    const db = new DatabaseSync(file); connections.add(db); return db
  }
  const open = (db, { initialize = false, minimumGeneration = 0, ...overrides } = {}) =>
    openStoredDirectory(db, { organizationId, accounts: [account()],
      clock: () => clock.now, ...overrides }, { initialize, minimumGeneration })
  return { dir, filename, clock, connect, open }
}

export const outcome = fn => { try { return { threw: false, value: fn() } } catch { return { threw: true } } }
export function assertNoPrincipal(directory, who = identity) {
  const one = outcome(() => directory.resolve(who)), many = outcome(() => directory.list())
  assert.ok(one.threw || one.value === null); assert.ok(many.threw || many.value.length === 0)
}
export const userTables = db => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name)
export const dump = db => JSON.stringify(userTables(db).map(name => db.prepare(`SELECT * FROM ${q(name)}`).all()))

export function assertFreshRevision(actual, previous) {
  const { revision, ...durable } = actual
  const { revision: previousRevision, ...previousDurable } = previous
  assert.deepEqual(durable, previousDurable)
  assert.equal(typeof revision, 'string')
  assert.ok(revision.length > 0)
  assert.notEqual(revision, previousRevision)
}
