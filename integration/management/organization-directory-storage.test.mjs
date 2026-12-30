import './organization/directory-storage/fault.test.mjs'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openStoredDirectory } from './organization/directory-storage/index.mjs'
import { createSessions } from './organization/session.mjs'

const start = 1_800_000_000_000
const organizationId = 'synthetic-org'
const oidc = { issuer: 'oidc-fixture', subject: 'shared-subject' }
const ldap = { issuer: 'ldap-fixture', subject: 'shared-subject' }
const ldapMapping = {
  subjectAttribute: 'uid', activeAttribute: 'enabled', rolesAttribute: 'roles',
  permissionsByRole: { reader: ['member.read', 'role.manage'], observer: ['device.read'] },
}
const base = { organizationId, role: 'viewer', enabled: true, sites: ['site-1'], groups: ['group-1'] }
const accounts = [
  { ...base, ...oidc, id: 'member-oidc', label: 'Synthetic OIDC', source: 'oidc',
    permissions: ['member.read', 'device.read', 'role.manage'] },
  { ...base, ...ldap, id: 'member-ldap', label: 'Synthetic LDAP', source: 'ldap',
    permissions: ['member.read', 'device.read'] },
]

function tableDump(db) {
  return db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()
    .map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())).join('\n')
}

function fixture(t, { initialize = true } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'rete-directory-storage-'))
  const path = join(folder, 'directory.sqlite')
  let now = start
  const clock = () => now
  const options = { organizationId, accounts, clock, ldapMapping }
  const connections = []
  const closeAll = () => { for (const db of connections.splice(0)) { try { db.close() } catch {} } }
  t.after(() => { closeAll(); rmSync(folder, { recursive: true, force: true }) })
  const openWith = (opts, controls) => {
    const db = new DatabaseSync(path); connections.push(db)
    return openStoredDirectory(db, opts, controls)
  }
  const open = controls => openWith(options, controls)
  return {
    path, options, clock, directory: initialize ? open({ initialize: true }) : null,
    connection: () => connections.at(-1), open, openWith, closeAll,
    reopen: controls => (closeAll(), open(controls)),
    advance: ms => { now += ms }, setTime: value => { now = value },
    oidcBatch: (records, at = now, extra = {}) => ({ organizationId, issuer: oidc.issuer, at, records, ...extra }),
    ldapBatch: (entries, at = now, extra = {}) => ({ organizationId, issuer: ldap.issuer, at, entries, ...extra }),
  }
}

test('first open initializes generation zero and OIDC state survives restart', t => {
  const f = fixture(t, { initialize: false })
  assert.throws(() => f.open())
  const directory = f.open({ initialize: true })
  assert.equal(directory.generation(), 0); assert.equal(directory.resolve(oidc), null)
  const active = [{ subject: oidc.subject, active: true }]
  directory.syncOidc(f.oidcBatch(active))
  const first = directory.resolve(oidc)
  assert.equal(first.permissions.includes('role.manage'), true); assert.equal(directory.generation(), 1)
  assert.throws(() => f.open({ initialize: true }))
  const reopened = f.reopen()
  assert.equal(reopened.generation(), 1)
  const restored = reopened.resolve(oidc)
  assert.equal(restored.syncedAt, start); assert.notEqual(restored.revision, first.revision)
  assert.throws(() => reopened.syncOidc(f.oidcBatch(active, start)))
  assert.throws(() => reopened.syncOidc(f.oidcBatch(active, start + 1)))
  assert.throws(() => reopened.syncOidc(f.oidcBatch(active, start - 300_001)))
  assert.equal(reopened.generation(), 1)
  f.advance(1); reopened.syncOidc(f.oidcBatch(active))
  assert.equal(reopened.generation(), 2)
})

test('LDAP grants stay within the configured subset and persist reduction and removal', async t => {
  const f = fixture(t)
  const { directory } = f
  const entry = { uid: ldap.subject, enabled: true, roles: ['reader', 'unmapped-role-xyz'] }
  directory.syncLdap(f.ldapBatch([entry, { uid: 'ghost-user-xyz', enabled: true, roles: ['reader'] }]))
  const first = directory.resolve(ldap)
  assert.deepEqual(first.permissions, ['member.read'])
  const dump = tableDump(f.connection())
  for (const raw of ['ghost-user-xyz', 'unmapped-role-xyz', ldap.subject]) assert.ok(!dump.includes(raw))
  const login = { organizationId, issuer: ldap.issuer, subject: ldap.subject, mfa: false, sessionRevision: 'login-1' }
  const sessions = createSessions({ organizationId, directory, authenticate: () => login, clock: f.clock })
  const token = await sessions.open({})
  const actor = (await sessions.current(token)).resolveActor()
  assert.equal(actor.permissions.includes('member.read'), true)
  f.advance(1); directory.syncLdap(f.ldapBatch([{ ...entry, roles: ['observer'] }]))
  await assert.rejects(sessions.current(token))
  assert.deepEqual(directory.resolve(ldap).permissions, ['device.read'])
  assert.notEqual(directory.resolve(ldap).revision, first.revision)
  const reduced = f.reopen()
  assert.deepEqual(reduced.resolve(ldap).permissions, ['device.read'])
  f.advance(1); reduced.syncLdap(f.ldapBatch([{ ...entry, enabled: false }]))
  assert.equal(reduced.resolve(ldap), null)
  const disabled = f.reopen()
  assert.equal(disabled.resolve(ldap), null)
  f.advance(1); disabled.syncLdap(f.ldapBatch([entry]))
  assert.ok(disabled.resolve(ldap))
  f.advance(1); disabled.syncLdap(f.ldapBatch([]))
  assert.equal(disabled.resolve(ldap), null)
  assert.equal(f.reopen().resolve(ldap), null)
})

test('issuer and subject bind exactly without implicit cross-provider joins', t => {
  const f = fixture(t)
  const { directory } = f
  directory.syncOidc(f.oidcBatch([{ subject: oidc.subject, active: true }]))
  assert.equal(directory.resolve(ldap), null)
  for (const identity of [
    { issuer: oidc.issuer, subject: 'other-subject' }, { issuer: 'OIDC-fixture', subject: oidc.subject },
    { subject: oidc.subject }, { issuer: oidc.issuer },
  ]) assert.equal(directory.resolve(identity), null)
  f.advance(1)
  directory.syncLdap(f.ldapBatch([
    { uid: ldap.subject, enabled: true, roles: ['reader'] },
    { uid: 'other-subject', enabled: true, roles: ['observer'] },
  ]))
  assert.equal(directory.resolve(oidc).id, 'member-oidc'); assert.equal(directory.resolve(ldap).id, 'member-ldap')
  assert.deepEqual(directory.resolve(oidc).permissions, ['member.read', 'device.read', 'role.manage'])
  assert.deepEqual(directory.resolve(ldap).permissions, ['member.read'])
  assert.equal(directory.resolve({ issuer: oidc.issuer, subject: 'other-subject' }), null)
  f.advance(1); directory.syncOidc(f.oidcBatch([{ subject: oidc.subject, active: false }]))
  assert.equal(directory.resolve(oidc), null)
  const reopened = f.reopen()
  assert.equal(reopened.resolve(oidc), null); assert.ok(reopened.resolve(ldap))
})

test('revoking an OIDC user invalidates signed sessions and re-registration does not resurrect', async t => {
  const f = fixture(t)
  const active = [{ subject: oidc.subject, active: true }]
  f.directory.syncOidc(f.oidcBatch(active))
  let login = { organizationId, issuer: oidc.issuer, subject: oidc.subject, mfa: false, sessionRevision: 'login-1' }
  const sessions = createSessions({ organizationId, directory: f.directory, authenticate: () => login, clock: f.clock })
  const token = await sessions.open({})
  const actor = (await sessions.current(token)).resolveActor()
  assert.equal(actor.permissions.includes('role.manage'), true)
  f.advance(1); f.directory.syncOidc(f.oidcBatch([]))
  await assert.rejects(sessions.current(token))
  assert.equal(f.directory.resolve(oidc), null)
  f.advance(1); f.directory.syncOidc(f.oidcBatch(active))
  assert.notEqual(f.directory.resolve(oidc).revision, actor.revision)
  await assert.rejects(sessions.current(token))
  login = { ...login, sessionRevision: 'login-2' }
  const next = await sessions.open({})
  assert.equal((await sessions.current(next)).resolveActor().id, 'member-oidc')
})

test('freshness ends immediately after 300000 ms and stale recovered data is filtered', t => {
  const f = fixture(t)
  f.directory.syncOidc(f.oidcBatch([{ subject: oidc.subject, active: true }]))
  f.advance(300_000)
  assert.equal(f.directory.resolve(oidc).syncedAt, start); assert.equal(f.directory.list().length, 1)
  f.advance(1)
  assert.equal(f.directory.resolve(oidc), null); assert.deepEqual(f.directory.list(), [])
  const reopened = f.reopen()
  assert.equal(reopened.resolve(oidc), null); assert.deepEqual(reopened.list(), [])
})

test('competing handles and changed organization or catalog fail closed', t => {
  const f = fixture(t)
  const other = f.openWith(f.options)
  const active = [{ subject: oidc.subject, active: true }]
  f.advance(1); f.directory.syncOidc(f.oidcBatch(active))
  let stale
  try { stale = other.resolve(oidc) } catch { stale = null }
  assert.equal(stale, null)
  f.advance(1); assert.throws(() => other.syncOidc(f.oidcBatch(active)))
  assert.equal(f.directory.generation(), 1)
  const changed = accounts.map(account => account.id === 'member-ldap'
    ? { ...account, permissions: ['member.read'] } : account)
  assert.throws(() => f.openWith({ ...f.options, organizationId: 'other-org' }))
  assert.throws(() => f.openWith({ ...f.options, accounts: changed }))
})

test('backwards clock and rollback below minimumGeneration fail closed', t => {
  const f = fixture(t)
  const active = [{ subject: oidc.subject, active: true }]
  f.directory.syncOidc(f.oidcBatch(active))
  f.advance(1_000)
  const current = f.reopen()
  f.setTime(start + 999)
  assert.throws(() => current.resolve(oidc))
  assert.throws(() => f.reopen())
  const g = fixture(t)
  g.directory.syncOidc(g.oidcBatch(active))
  const backup = g.path + '.bak'
  g.closeAll(); copyFileSync(g.path, backup)
  const second = g.reopen(); g.advance(1); second.syncOidc(g.oidcBatch(active))
  g.closeAll(); copyFileSync(backup, g.path)
  assert.throws(() => g.reopen({ minimumGeneration: 2 }))
  assert.equal(g.reopen({ minimumGeneration: 1 }).generation(), 1)
})
