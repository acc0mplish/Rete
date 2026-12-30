import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { openStoredDirectory } from './organization/directory-storage/index.mjs'
import { createDirectoryRefresh } from './organization/directory-storage/refresh.mjs'
import './organization/directory-storage/refresh-login.test.mjs'

const start = 1_800_000_000_000
const organizationId = 'synthetic-refresh'
const oidc = { issuer: 'oidc-fixture', subject: 'oidc-subject' }
const ldap = { issuer: 'ldap-fixture', subject: 'ldap-subject' }

function account(identity, source) {
  return {
    ...identity, organizationId, id: source, label: source, role: 'viewer',
    source, enabled: true, permissions: ['member.read', 'device.read'],
    sites: ['site-1'], groups: ['group-1'],
  }
}

function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'rete-directory-refresh-'))
  const path = join(folder, 'directory.sqlite')
  let now = start
  const clock = () => now
  const options = {
    organizationId, clock, accounts: [account(oidc, 'oidc'), account(ldap, 'ldap')],
    ldapMapping: {
      subjectAttribute: 'uid', activeAttribute: 'enabled', rolesAttribute: 'roles',
      permissionsByRole: { reader: ['member.read'] },
    },
  }
  let db
  t.after(() => {
    try {
      db?.close()
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
  function open(controls) {
    db?.close()
    db = new DatabaseSync(path)
    return openStoredDirectory(db, options, controls)
  }
  const directory = open({ initialize: true })
  return {
    directory, clock, reopen: () => open({ minimumGeneration: directory.generation() }),
    advance: ms => { now += ms },
    oidcBatch: (active = true, at = now) => ({
      organizationId, issuer: oidc.issuer, at, records: [{ subject: oidc.subject, active }],
    }),
    ldapBatch: (present = true, at = now) => ({
      organizationId, issuer: ldap.issuer, at,
      entries: present ? [{ uid: ldap.subject, enabled: true, roles: ['reader', 'unmapped'] }] : [],
    }),
    refresh(providers, timeoutMs) {
      const refresh = createDirectoryRefresh({ directory, organizationId, providers, clock, timeoutMs })
      t.after(() => refresh.close())
      return refresh
    },
  }
}
const oidcProvider = read => ({ issuer: oidc.issuer, source: 'oidc', read })
const ldapProvider = read => ({ issuer: ldap.issuer, source: 'ldap', read })

test('first tick applies both sources and the exact next minute persists revocations', async t => {
  const f = fixture(t)
  const { directory } = f
  let active = true
  const reads = [0, 0]
  const refresh = f.refresh([
    oidcProvider(async signal => {
      assert.ok(signal instanceof AbortSignal && !signal.aborted)
      reads[0]++
      return f.oidcBatch(active)
    }),
    ldapProvider(async () => {
      reads[1]++
      return f.ldapBatch(active)
    }),
  ])
  assert.deepEqual(await refresh.tick(), ['applied', 'applied'])
  assert.deepEqual(directory.resolve(oidc)?.permissions, ['member.read', 'device.read'])
  assert.deepEqual(directory.resolve(ldap)?.permissions, ['member.read'])
  active = false
  f.advance(59_999)
  assert.deepEqual(await refresh.tick(), ['deferred', 'deferred'])
  assert.deepEqual(reads, [1, 1])
  f.advance(1)
  assert.deepEqual(await refresh.tick(), ['applied', 'applied'])
  assert.deepEqual(reads, [2, 2])
  assert.equal(directory.generation(), 4)
  assert.equal(directory.resolve(oidc), null)
  assert.equal(directory.resolve(ldap), null)
  refresh.close()
  const reopened = f.reopen()
  assert.equal(reopened.generation(), 4)
  assert.deepEqual(reopened.list(), [])
})

test('preserves batch timestamps at the five-minute boundary and rejects stale or older snapshots', async t => {
  const f = fixture(t)
  const { directory } = f
  let at = start
  const refresh = f.refresh([oidcProvider(async () => f.oidcBatch(true, at))])
  f.advance(300_000)
  assert.deepEqual(await refresh.tick(), ['applied'])
  assert.equal(directory.resolve(oidc)?.syncedAt, start)
  f.advance(1)
  assert.equal(directory.resolve(oidc), null)
  f.advance(59_999)
  at = start + 1
  assert.deepEqual(await refresh.tick(), ['unavailable'])
  assert.equal(directory.generation(), 1)
  f.advance(60_000)
  at = f.clock()
  assert.deepEqual(await refresh.tick(), ['applied'])
  f.advance(60_000)
  at--
  assert.deepEqual(await refresh.tick(), ['unavailable'])
  assert.equal(directory.resolve(oidc)?.syncedAt, at + 1)
  assert.equal(directory.generation(), 2)
})

test('hanging source permits independent progress and late timeout reply cannot overwrite', { timeout: 3_000 }, async t => {
  const f = fixture(t)
  const { directory } = f
  let release
  let signal
  const pending = new Promise(resolve => { release = resolve })
  let oidcReads = 0
  const refresh = f.refresh([
    oidcProvider(input => {
      signal = input
      return ++oidcReads === 1 ? pending : Promise.resolve(f.oidcBatch())
    }),
    ldapProvider(async () => f.ldapBatch(false)),
  ], 250)
  directory.syncLdap(f.ldapBatch())
  f.advance(1)
  const tick = refresh.tick()
  assert.deepEqual(await refresh.tick(), ['deferred', 'deferred'])
  await setImmediate()
  assert.equal(signal.aborted, false)
  assert.equal(directory.resolve(ldap), null)
  assert.equal(directory.generation(), 2)
  assert.deepEqual(await tick, ['unavailable', 'applied'])
  assert.equal(signal.aborted, true)
  f.advance(60_000)
  assert.deepEqual(await refresh.tick(), ['applied', 'applied'])
  f.advance(1)
  release(f.oidcBatch(false))
  await setImmediate()
  assert.ok(directory.resolve(oidc))
  assert.equal(directory.generation(), 4)
})

test('close aborts a pending read and discards a late reply', { timeout: 3_000 }, async t => {
  const f = fixture(t)
  let release
  let signal
  const pending = new Promise(resolve => { release = resolve })
  const refresh = f.refresh([oidcProvider(input => { signal = input; return pending })], 10_000)
  const tick = refresh.tick()
  await setImmediate()
  assert.ok(signal instanceof AbortSignal && !signal.aborted)
  refresh.close()
  assert.equal(signal.aborted, true)
  assert.deepEqual(await tick, ['unavailable'])
  release(f.oidcBatch())
  await setImmediate()
  f.advance(60_000)
  assert.deepEqual(await refresh.tick(), ['deferred'])
  assert.equal(f.directory.generation(), 0)
  assert.equal(f.directory.resolve(oidc), null)
})

test('rejects mismatched batches and redacts synchronous and asynchronous source errors', async t => {
  const f = fixture(t)
  const secret = new Error('synthetic credential from source')
  let oidcRead = () => { throw secret }
  let ldapRead = async () => { throw secret }
  const refresh = f.refresh([oidcProvider(() => oidcRead()), ldapProvider(() => ldapRead())])
  assert.deepEqual(await refresh.tick(), ['unavailable', 'unavailable'])
  f.advance(59_999)
  assert.deepEqual(await refresh.tick(), ['deferred', 'deferred'])
  f.advance(1)
  oidcRead = async () => ({ ...f.oidcBatch(), organizationId: organizationId + '-other' })
  ldapRead = async () => ({ ...f.oidcBatch(), issuer: ldap.issuer })
  assert.deepEqual(await refresh.tick(), ['unavailable', 'unavailable'])
  const wrongIssuer = f.refresh([{ ...oidcProvider(async () => f.oidcBatch()), issuer: 'other-issuer' }])
  assert.deepEqual(await wrongIssuer.tick(), ['unavailable'])
  assert.equal(f.directory.generation(), 0)
  assert.deepEqual(f.directory.list(), [])
})
