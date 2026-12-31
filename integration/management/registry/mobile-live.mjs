import { types } from 'node:util'
import { utcMillis } from './mobile-binding.mjs'
import { projectMobileRole, validReport } from './mobile-state.mjs'
import { fail } from './validation.mjs'

const schema = `
  CREATE TABLE IF NOT EXISTS mobile_live (
    organization_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    site_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    platform TEXT NOT NULL CHECK (platform IN ('android', 'ios')),
    role TEXT NOT NULL CHECK (role IN ('controller', 'share')),
    observation_epoch INTEGER NOT NULL,
    sequence INTEGER NOT NULL,
    share_generation INTEGER,
    ended_share INTEGER NOT NULL DEFAULT 0,
    phase TEXT,
    resumed INTEGER,
    accessibility TEXT,
    received_at INTEGER NOT NULL,
    PRIMARY KEY (organization_id, device_id)
  ) STRICT;
`

export function mobileReportsEnabled(env = process.env) {
  return env.RETE_MOBILE_REPORTS === '1'
}

export function ensureMobileLiveSchema(db) {
  db.exec(schema)
}

// Keep at most one sample per current active device binding.
export function reconcileMobileLive(db, organizationId) {
  ensureMobileLiveSchema(db)
  db.prepare('DELETE FROM mobile_live WHERE organization_id != ?').run(organizationId)
  db.prepare(`
    DELETE FROM mobile_live
    WHERE NOT EXISTS (
      SELECT 1 FROM installation AS i
      JOIN assignment AS a ON a.id = i.id AND a.generation = i.generation
      WHERE i.active = 1 AND i.id = mobile_live.device_id
        AND i.generation = mobile_live.generation AND a.site = mobile_live.site_id
    )
  `).run()
}

export function createMobileLive({ db, organizationId, clock = Date.now }) {
  ensureMobileLiveSchema(db)
  const find = db.prepare(
    'SELECT * FROM mobile_live WHERE organization_id = ? AND device_id = ?',
  )
  const save = db.prepare(`
    INSERT INTO mobile_live (
      organization_id, device_id, site_id, generation, platform, role,
      observation_epoch, sequence, share_generation, ended_share,
      phase, resumed, accessibility, received_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(organization_id, device_id) DO UPDATE SET
      site_id = excluded.site_id, generation = excluded.generation,
      platform = excluded.platform, role = excluded.role,
      observation_epoch = excluded.observation_epoch, sequence = excluded.sequence,
      share_generation = excluded.share_generation, ended_share = excluded.ended_share,
      phase = excluded.phase, resumed = excluded.resumed,
      accessibility = excluded.accessibility, received_at = excluded.received_at
  `)

  function ingest(saved, input, receivedAt = clock()) {
    if (types.isProxy(input) || !validReport(input)) fail(400, 'invalid-report')
    if (!saved || saved.id !== input.deviceId || saved.generation !== input.generation ||
        saved.site !== input.siteId || organizationId !== input.organizationId) {
      fail(403, 'forbidden')
    }
    if (saved.report_suspended) fail(403, 'forbidden')
    if (!utcMillis(receivedAt)) fail(503, 'unavailable')

    const report = { ...input }
    const row = find.get(organizationId, report.deviceId)
    const base = row && row.generation === saved.generation && row.site_id === saved.site
      ? row
      : {
          observation_epoch: 0, sequence: 0, share_generation: null, ended_share: 0,
          platform: null, role: null, received_at: null,
        }
    if (report.observationEpoch < base.observation_epoch) fail(409, 'stale-mobile-report')
    if (base.received_at !== null && receivedAt < base.received_at) fail(409, 'stale-mobile-report')

    const newEpoch = report.observationEpoch > base.observation_epoch
    if (!newEpoch) {
      if (report.platform !== base.platform || report.role !== base.role) {
        fail(409, 'stale-mobile-report')
      }
      if (report.sequence <= base.sequence) fail(409, 'stale-mobile-report')
    }

    let endedShare = base.ended_share
    let shareGeneration = newEpoch && report.role === 'controller' ? null : base.share_generation
    if (report.role === 'share') {
      if (report.shareGeneration <= endedShare) fail(409, 'stale-mobile-report')
      if (!newEpoch && base.share_generation !== null &&
          report.shareGeneration < base.share_generation) {
        fail(409, 'stale-mobile-report')
      }
      shareGeneration = report.shareGeneration
      if (report.phase === 'stopped') endedShare = Math.max(endedShare, report.shareGeneration)
    } else {
      shareGeneration = null
    }

    const androidShare = report.role === 'share' && report.platform === 'android'
    const result = save.run(
      organizationId, report.deviceId, saved.site, saved.generation,
      report.platform, report.role, report.observationEpoch, report.sequence,
      shareGeneration, endedShare,
      report.role === 'share' ? report.phase : null,
      androidShare ? Number(report.resumed) : null,
      androidShare ? report.accessibility : null,
      receivedAt,
    )
    if (result.changes !== 1) fail(503, 'unavailable')
    return { accepted: true }
  }

  function read(saved, now = clock()) {
    if (!saved || saved.report_suspended || typeof saved.site !== 'string' ||
        !Number.isSafeInteger(saved.generation)) return null
    const row = find.get(organizationId, saved.id)
    if (!row || row.generation !== saved.generation || row.site_id !== saved.site) return null
    if (!utcMillis(now)) return null
    const report = {
      organizationId, siteId: row.site_id, deviceId: saved.id, generation: row.generation,
      observationEpoch: row.observation_epoch, sequence: row.sequence,
      platform: row.platform, role: row.role,
    }
    if (row.role === 'share') {
      report.shareGeneration = row.share_generation
      report.phase = row.phase
      if (row.platform === 'android') {
        report.resumed = row.resumed === 1
        report.accessibility = row.accessibility
      }
    }
    if (!validReport(report)) return null
    return projectMobileRole(report, row.received_at, now)
  }

  return Object.freeze({ ingest, read })
}
