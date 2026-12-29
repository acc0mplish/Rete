import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRegistry } from '../registry.mjs'
import { admin, device, invalid, otherAdmin, review, stale, unavailable, viewer } from './relay-notices-fixture.mjs'
import { observation, start } from './relay-alerts-fixture.mjs'

export { admin, device, invalid, otherAdmin, review, stale, unavailable, viewer }

export const readAudit = 'relay_owner_read_audit'
export const changeAudit = 'relay_owner_change_audit'
export const ownerState = 'relay_owner_state'
export const hex = /^[a-f0-9]{64}$/

export function ownerFixture(t, devices = [device(1)], organizationId = 'org', initialMembers = [admin, otherAdmin, viewer]) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-relay-owners-'))
  const filename = join(directory, 'registry.sqlite')
  let registry
  let db
  t.after(() => {
    db?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })

  function restart(members = initialMembers, currentDevices = devices) {
    registry?.close()
    registry = undefined
    registry = createRegistry({
      db: filename, devices: currentDevices, members,
      organization: { id: organizationId, label: 'Fleet' },
      sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }],
    })
  }

  restart()
  db = new DatabaseSync(filename)
  const rows = table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
  return {
    db, restart, rows,
    at: offset => t.mock.timers.setTime(start + offset),
    snapshot: () => [rows(ownerState), rows(changeAudit), rows(readAudit)],
    scope: member => registry.me(member).scopeRevision,
    notices: (member = admin) => registry.relayNotices(member, new URLSearchParams()).items,
    ack: (member, group) => registry.ackRelayNotice(member, review(group)),
    report(target, sequence, status = 'failed') {
      assert.deepEqual(registry.report(target.fingerprint, {
        id: target.id, generation: target.generation, sequence, os: 'linux', version: '1.0.0',
        ...observation(target.relayPool, status),
      }), { accepted: true })
    },
    read(group, member = admin, params = new URLSearchParams(review(group))) {
      assert.equal(typeof registry.relayOwners, 'function', 'public registry.relayOwners must exist')
      return registry.relayOwners(member, params)
    },
    post(body, member = admin) {
      assert.equal(typeof registry.assignRelayOwner, 'function', 'public registry.assignRelayOwner must exist')
      return registry.assignRelayOwner(member, body)
    },
  }
}

export function assignBody({ pool, revision, assignmentRevision }, ownerId) {
  return { pool, revision, assignmentRevision, ownerId }
}

export function expectOwners(f, actual, group, unassigned, owners = [], orphaned = 0, member = admin) {
  assert.match(actual.assignmentRevision, hex)
  assert.deepEqual(actual, {
    scopeRevision: f.scope(member), ...review(group), assignmentRevision: actual.assignmentRevision,
    affected: group.affected, unassigned, orphaned, owners,
  })
  assert.equal(group.affected, unassigned + orphaned + owners.reduce((sum, owner) => sum + owner.count, 0))
  return actual
}

export const owned = (member, count) => [{ id: member.id, count }]
export const setOwnerClock = t => t.mock.timers.enable({ apis: ['Date'], now: start })
