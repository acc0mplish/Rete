import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRegistry } from '../registry.mjs'
import { admin, device, fixture, iso, observation, start, viewer } from './relay-alerts-fixture.mjs'

export { admin, device, iso, start, viewer }
export const otherAdmin = {
  ...admin, id: 'second-admin', subject: 'second-admin',
}
export const stale = { status: 409, code: 'stale-review' }
export const invalid = { status: 400, code: 'invalid-query' }
export const unavailable = { status: 503, code: 'unavailable' }

export function noticeFixture(t, devices = [device(1)]) {
  const f = fixture(t, devices)
  const { file } = f.db.prepare('PRAGMA database_list').get()
  const sites = [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }]
  let registry
  t.after(() => registry?.close())

  function restart(currentDevices = devices, currentSites = sites) {
    registry?.close()
    registry = undefined
    registry = createRegistry({
      db: file, devices: currentDevices, sites: currentSites, members: [admin, otherAdmin, viewer],
      organization: { id: 'org', label: 'Fleet' },
    })
  }

  restart()
  return {
    db: f.db, restart,
    at: offset => t.mock.timers.setTime(start + offset),
    scope: (member = admin) => registry.me(member).scopeRevision,
    read: (member = admin, params = new URLSearchParams()) => registry.relayNotices(member, params),
    page(member, { pool, revision }, offset = 0) {
      return registry.relayNotices(member, new URLSearchParams({ pool, revision, offset }))
    },
    ack: (member, body) => registry.ackRelayNotice(member, body),
    report(target, sequence, status = 'failed') {
      assert.deepEqual(registry.report(target.fingerprint, {
        id: target.id, generation: target.generation, sequence, os: 'linux', version: '1.0.0',
        ...observation(target.relayPool, status),
      }), { accepted: true })
    },
    control(target, action) {
      const { revision } = registry.detail(admin, target.id).device.reportControl
      registry.controlReport(admin, target.id, { action, revision })
    },
    outage(active) {
      assert.equal(f.db.prepare(
        "UPDATE site_review_outage SET active = ?, generation = ? WHERE site = 'a'",
      ).run(active, randomUUID()).changes, 1)
    },
    rows: table => f.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
  }
}

export const review = ({ pool, revision }) => ({ pool, revision })
export const summary = (group, affected, unread = affected, at = start) => ({
  ...review(group), affected, unread, lastFailureAt: iso(at),
})
export const detail = (target, acknowledged = false, state = 'failed', at = start) => ({
  id: target.id, generation: target.generation, siteId: target.site,
  state, lastFailureAt: iso(at), acknowledged,
})
export const confirmation = (f, member, group) => ({
  scopeRevision: f.scope(member), ...review(group), affected: group.affected, acknowledged: true,
})
