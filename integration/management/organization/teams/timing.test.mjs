import assert from 'node:assert/strict'
import test from 'node:test'
import { fail } from '../../registry/validation.mjs'
import { validPrincipal, validTime } from '../session.mjs'
import { createOrganizationDirectory } from '../directory.mjs'
import { createTeamRoster } from './roster.mjs'

const organizationId = 'synthetic-org'
const issuer = 'https://issuer.invalid'
const start = 1_800_000_000_000

function account(id, role, permissions) {
  return { organizationId, id, issuer, subject: `${id}-subject`, label: id, role, source: 'oidc',
    enabled: true, permissions, sites: ['s1'], groups: ['group-1'] }
}

function fixture({ wrap = false } = {}) {
  let now = start
  const clock = () => now
  const accounts = [account('admin', 'admin', ['member.read', 'member.assign', 'member.edit']),
    account('viewer', 'viewer', ['device.read'])]
  const base = createOrganizationDirectory({ organizationId, accounts, clock })
  const state = { override: null }
  const cache = new WeakMap()
  function project(member) {
    if (!member || state.override?.id !== member.id) return member
    const stamp = JSON.stringify(state.override.fields)
    const saved = cache.get(member)
    if (saved?.stamp === stamp) return saved.value
    const value = { ...member, ...state.override.fields }
    cache.set(member, { stamp, value })
    return value
  }
  const directory = wrap ? {
    list: () => base.list().map(project),
    resolve: identity => project(base.resolve(identity)),
    syncOidc: batch => base.syncOidc(batch),
  } : base
  function sync(active) {
    base.syncOidc({ organizationId, issuer, at: now, records: [
      { subject: 'admin-subject', active: true }, { subject: 'viewer-subject', active },
    ] })
  }
  sync(true)

  const sessions = new WeakMap()
  let hold = null
  let sequence = 0
  const orgConsole = Object.freeze({
    async review(session) {
      const scopeRevision = sessions.get(session)
      if (!scopeRevision) fail(401, 'organization-session-invalid')
      if (hold) {
        const waiting = hold
        hold = null
        await waiting()
      }
      const actor = directory.resolve({ issuer, subject: 'admin-subject' })
      if (!actor || actor.role !== 'admin' || !actor.permissions.includes('member.read')) {
        fail(403, 'organization-review-forbidden')
      }
      const checkedAt = clock()
      if (!validTime(checkedAt) || actor.syncedAt > checkedAt) fail(409, 'invalid-review-clock')
      let directorySyncedAt = actor.syncedAt
      const rows = []
      const ids = new Set()
      for (const member of directory.list()) {
        if (member?.organizationId !== organizationId || member.enabled !== true ||
            !member.sites.length || !member.sites.every(site => actor.sites.includes(site)) ||
            !member.groups.length || !member.groups.every(group => actor.groups.includes(group))) continue
        if (rows.length === 200 || ids.has(member.id) || !validPrincipal(member, organizationId, checkedAt)) {
          fail(409, 'invalid-directory-snapshot')
        }
        ids.add(member.id)
        directorySyncedAt = Math.min(directorySyncedAt, member.syncedAt)
        rows.push(Object.freeze({
          id: member.id, label: member.label, role: member.role,
          siteCount: member.sites.length, groupCount: member.groups.length,
          permissions: Object.freeze(member.permissions.filter(permission => actor.permissions.includes(permission))),
        }))
      }
      return Object.freeze({
        organizationId, principalId: actor.id, scopeRevision, checkedAt, directorySyncedAt,
        rows: Object.freeze(rows),
      })
    },
  })
  const session = Object.freeze(Object.create(null))
  sessions.set(session, `scope-${++sequence}`)
  const roster = createTeamRoster({
    organizationId, orgConsole, directory, clock,
    teams: [{ id: 'inside', label: 'Inside', siteId: 's1', groupId: 'group-1' }],
  })
  return {
    roster, session, state, sync,
    advance: ms => { now += ms },
    pauseNextReview: fn => { hold = fn },
  }
}

function command(snapshot, action, value) {
  return {
    organizationId: snapshot.organizationId,
    principalId: snapshot.principalId,
    scopeRevision: snapshot.scopeRevision,
    version: snapshot.version,
    memberId: 'viewer',
    action,
    ...(action === 'assign' ? { teamId: value } : { alias: value }),
  }
}

function viewerRow(snapshot) {
  return snapshot.rows.find(row => row.id === 'viewer')
}

test('revoking and re-adding a target during review rejects the change without inherited overlay', async () => {
  const { roster, session, sync, advance, pauseNextReview } = fixture()
  const first = await roster.read(session)
  assert.equal(first.canAssign, true)
  assert.equal(first.canEdit, true)
  assert.deepEqual(viewerRow(first),
    { id: 'viewer', label: 'viewer', alias: null, teamId: null, eligibleTeamIds: ['inside'] })

  const edited = await roster.change(session, command(first, 'edit', 'legacy-alias'))
  assert.equal(viewerRow(edited).alias, 'legacy-alias')
  const assigned = await roster.change(session, command(edited, 'assign', 'inside'))
  assert.equal(viewerRow(assigned).teamId, 'inside')

  let enteredResolve
  const entered = new Promise(resolve => { enteredResolve = resolve })
  let releaseResolve
  const release = new Promise(resolve => { releaseResolve = resolve })
  pauseNextReview(() => { enteredResolve(); return release })
  const pending = roster.change(session, command(assigned, 'edit', 'late-alias'))
  await entered
  advance(1000)
  sync(false)
  advance(1000)
  sync(true)
  releaseResolve()

  await assert.rejects(pending, error => error?.status === 409)
  const fresh = await roster.read(session)
  assert.equal(viewerRow(fresh).alias, null)
  assert.equal(viewerRow(fresh).teamId, null)
  const audit = JSON.stringify(roster.audit())
  assert.ok(!audit.includes('legacy-alias') && !audit.includes('late-alias'))
})

test('directory freshness accepts the five minute boundary and rejects one millisecond past it', async () => {
  const { roster, session, advance } = fixture()
  advance(300_000)
  const snapshot = await roster.read(session)
  const changed = await roster.change(session, command(snapshot, 'edit', 'at-boundary'))
  assert.equal(viewerRow(changed).alias, 'at-boundary')
  advance(1)
  await assert.rejects(roster.read(session), error => error?.status === 409)
  await assert.rejects(roster.change(session, command(changed, 'assign', 'inside')),
    error => error?.status === 409)
})

test('a downgraded authenticated principal rejects a change built from the previous snapshot', async () => {
  const { roster, session, state } = fixture({ wrap: true })
  const snapshot = await roster.read(session)
  assert.equal(snapshot.canAssign, true)
  state.override = { id: 'admin', fields: { permissions: ['member.read', 'member.edit'] } }
  await assert.rejects(roster.change(session, command(snapshot, 'assign', 'inside')),
    error => error?.status === 403)
  const fresh = await roster.read(session)
  assert.equal(fresh.canAssign, false)
  assert.equal(fresh.canEdit, true)
  assert.equal(viewerRow(fresh).teamId, null)
  state.override = { id: 'admin', fields: { role: 'viewer' } }
  await assert.rejects(roster.read(session), error => error?.status === 403)
})
