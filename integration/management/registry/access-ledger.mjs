import { createHash, randomUUID } from 'node:crypto'
import { fail } from './validation.mjs'

const auditProjectionBatchLimit = 32
const auditProjectionReadLimit = 33
const projectionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const actorKeyPattern = /^[0-9a-f]{64}$/
const auditAckFields = ['id', 'projectionId', 'org', 'actorKey', 'at']
const assignableRoles = ['viewer', 'delegate', 'employee', 'disabled']
const delegateGrants = ['reports', 'audit', 'support']
const setFields = ['id', 'version', 'role', 'sites', 'devices', 'until', 'grants']
const correctedAssignmentCause = 'assignment-change-after-correction'
const configShrinkAssignmentCause = 'assignment-change-config-shrink'
const revocationEventsLimit = 4
const revocationEventsLookup = 16
const maxRevocationEventTime = 8_640_000_000_000_000
const revocationEventCauses = ['assignment-change', 'binding-change', 'expiry', 'identity-change']

export function createAccessLedger({ db, organizationId, members, sites, devices, readActive } = {}) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    fail(500, 'invalid-access-ledger')
  }
  if (typeof organizationId !== 'string' || organizationId === '') {
    fail(500, 'invalid-access-ledger')
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS access_ledger_assignments (
      organization_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      role TEXT NOT NULL,
      sites_json TEXT NOT NULL,
      devices_json TEXT NOT NULL,
      grants_json TEXT NOT NULL,
      until INTEGER,
      version INTEGER NOT NULL,
      issuer TEXT NOT NULL,
      subject TEXT NOT NULL,
      pending_revocation INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (organization_id, member_id)
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS access_ledger_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      organization_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      actor_issuer TEXT NOT NULL,
      actor_subject TEXT NOT NULL,
      action TEXT NOT NULL,
      target_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      detail TEXT NOT NULL,
      at INTEGER NOT NULL
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS access_ledger_projection_outbox (
      id INTEGER PRIMARY KEY,
      organization_id TEXT NOT NULL,
      projection_id TEXT NOT NULL
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS access_ledger_projection_acks (
      organization_id TEXT NOT NULL,
      audit_id INTEGER NOT NULL,
      projection_id TEXT NOT NULL,
      PRIMARY KEY (organization_id, audit_id, projection_id)
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS access_ledger_authority_loss (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      organization_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      cause TEXT NOT NULL,
      lost_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      legacy_classification TEXT,
      UNIQUE (organization_id, member_id, version, cause, lost_json)
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS access_ledger_revocation_receipts (
      organization_id TEXT NOT NULL,
      receipt_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      confirmed_at INTEGER NOT NULL,
      loss_cutoff INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (organization_id, receipt_id)
    )
  `)
  const withTransaction = fn => {
    db.exec('SAVEPOINT access_ledger_change')
    try {
      const result = fn()
      db.exec('RELEASE access_ledger_change')
      return result
    } catch (error) {
      try {
        db.exec('ROLLBACK TO access_ledger_change')
        db.exec('RELEASE access_ledger_change')
      } catch {
        // Preserve the original failure.
      }
      throw error
    }
  }

  const lossColumns = db.prepare('PRAGMA table_info(access_ledger_authority_loss)').all()
  const needsLegacyClassification = !lossColumns.some(column => column.name === 'legacy_classification')
  const addLegacyClassification = () => {
    db.exec('ALTER TABLE access_ledger_authority_loss ADD COLUMN legacy_classification TEXT')
  }
  const receiptColumns = db.prepare('PRAGMA table_info(access_ledger_revocation_receipts)').all()
  if (!receiptColumns.some(column => column.name === 'loss_cutoff')) {
    withTransaction(() => {
      db.exec('ALTER TABLE access_ledger_revocation_receipts ADD COLUMN loss_cutoff INTEGER NOT NULL DEFAULT 0')
      if (needsLegacyClassification) addLegacyClassification()
      const receipts = db.prepare(`
        SELECT organization_id, receipt_id, member_id, version, confirmed_at
        FROM access_ledger_revocation_receipts
      `).all()
      const losses = db.prepare(`
        SELECT id, organization_id, member_id, version, at
        FROM access_ledger_authority_loss
        ORDER BY id
      `).all()
      const updateCutoff = db.prepare(`
        UPDATE access_ledger_revocation_receipts
        SET loss_cutoff = ?
        WHERE organization_id = ? AND receipt_id = ?
      `)
      for (const receipt of receipts) {
        let firstIneligible = null
        let maxId = null
        for (const loss of losses) {
          if (loss.organization_id !== receipt.organization_id ||
              loss.member_id !== receipt.member_id) continue
          if (maxId === null || loss.id > maxId) maxId = loss.id
          const ineligible =
            loss.at >= receipt.confirmed_at || loss.version > receipt.version
          if (ineligible && (firstIneligible === null || loss.id < firstIneligible)) {
            firstIneligible = loss.id
          }
        }
        const cutoff = firstIneligible !== null ? firstIneligible - 1 : (maxId ?? 0)
        const cutoffWrite = updateCutoff.run(cutoff, receipt.organization_id, receipt.receipt_id)
        if (cutoffWrite.changes !== 1) fail(503, 'unavailable')
      }
      db.exec(`
        UPDATE access_ledger_assignments
        SET pending_revocation = 1
        WHERE pending_revocation = 0
          AND EXISTS (
            SELECT 1
            FROM access_ledger_authority_loss l
            WHERE l.organization_id = access_ledger_assignments.organization_id
              AND l.member_id = access_ledger_assignments.member_id
              AND l.version = access_ledger_assignments.version
              AND l.id > COALESCE((
                SELECT MAX(r.loss_cutoff)
                FROM access_ledger_revocation_receipts r
                WHERE r.organization_id = access_ledger_assignments.organization_id
                  AND r.member_id = access_ledger_assignments.member_id
                  AND r.version = access_ledger_assignments.version
              ), 0)
          )
      `)
      const unanswered = db.prepare(`
        SELECT 1 AS present
        FROM access_ledger_assignments a
        WHERE a.pending_revocation = 0
          AND EXISTS (
            SELECT 1
            FROM access_ledger_authority_loss l
            WHERE l.organization_id = a.organization_id
              AND l.member_id = a.member_id
              AND l.version = a.version
              AND l.id > COALESCE((
                SELECT MAX(r.loss_cutoff)
                FROM access_ledger_revocation_receipts r
                WHERE r.organization_id = a.organization_id
                  AND r.member_id = a.member_id
                  AND r.version = a.version
              ), 0)
          )
        LIMIT 1
      `).get()
      if (unanswered) fail(503, 'unavailable')
    })
  } else if (needsLegacyClassification) {
    withTransaction(addLegacyClassification)
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS access_ledger_identity_invalidations (
      organization_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      issuer TEXT NOT NULL,
      subject TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (organization_id, member_id, version, issuer, subject)
    )
  `)

  const siteList = normalizeSites(sites)
  const siteIds = new Set(siteList.map(site => site.id))
  const memberMap = normalizeMembers(members)

  const getDevice = id => {
    if (devices && typeof devices.get === 'function') return devices.get(id)
    if (Array.isArray(devices)) return devices.find(device => device && device.id === id)
    if (devices && typeof devices === 'object') return devices[id]
    return undefined
  }

  const readActiveRows = () => {
    if (typeof readActive !== 'function') return []
    const value = readActive()
    if (Array.isArray(value)) return value
    if (value instanceof Map) return [...value.values()]
    if (value && typeof value[Symbol.iterator] === 'function') return [...value]
    return []
  }

  const snapshot = () => {
    const grouped = new Map()
    for (const row of readActiveRows()) {
      const active = normalizeActive(row)
      if (!active) continue
      const rows = grouped.get(active.id)
      if (rows) rows.push(active)
      else grouped.set(active.id, [active])
    }
    const current = new Map()
    for (const [id, rows] of grouped) {
      if (rows.length !== 1) continue
      const active = rows[0]
      const config = getDevice(id)
      if (!matchesConfig(active, config, siteIds)) continue
      current.set(id, { active, config })
    }
    return current
  }

  const readActiveSnapshot = () => {
    if (typeof readActive !== 'function') return null
    try {
      return snapshot()
    } catch {
      return null
    }
  }

  const latestLossId = memberId => {
    const row = db.prepare(`
      SELECT MAX(id) AS id
      FROM access_ledger_authority_loss
      WHERE organization_id = ? AND member_id = ?
    `).get(organizationId, memberId)
    return row && row.id !== null && row.id !== undefined ? row.id : null
  }

  const latestLossIdForVersion = (memberId, version) => {
    const row = db.prepare(`
      SELECT MAX(id) AS id
      FROM access_ledger_authority_loss
      WHERE organization_id = ? AND member_id = ? AND version = ?
    `).get(organizationId, memberId, version)
    return row && row.id !== null && row.id !== undefined ? row.id : null
  }

  const latestReceiptCutoffForVersion = (memberId, version) => {
    const row = db.prepare(`
      SELECT MAX(loss_cutoff) AS cutoff
      FROM access_ledger_revocation_receipts
      WHERE organization_id = ? AND member_id = ? AND version = ?
    `).get(organizationId, memberId, version)
    return row && row.cutoff !== null && row.cutoff !== undefined ? row.cutoff : null
  }

  const hasUnconfirmedLoss = (memberId, version) => {
    const lossId = latestLossIdForVersion(memberId, version)
    if (lossId === null) return false
    const cutoff = latestReceiptCutoffForVersion(memberId, version)
    return cutoff === null || lossId > cutoff
  }

  const latestLossAt = memberId => {
    const row = db.prepare(`
      SELECT MAX(at) AS at
      FROM access_ledger_authority_loss
      WHERE organization_id = ? AND member_id = ?
    `).get(organizationId, memberId)
    return row && row.at !== null && row.at !== undefined ? row.at : null
  }

  const reconcilePending = (memberId, version) => {
    const row = db.prepare(`
      SELECT pending_revocation
      FROM access_ledger_assignments
      WHERE organization_id = ? AND member_id = ? AND version = ?
    `).get(organizationId, memberId, version)
    if (!row) return false
    const stored = row.pending_revocation === 1 || row.pending_revocation === true
    const pending = stored || hasUnconfirmedLoss(memberId, version)
    if (pending !== stored) {
      const write = db.prepare(`
        UPDATE access_ledger_assignments
        SET pending_revocation = ?
        WHERE organization_id = ? AND member_id = ? AND version = ?
      `).run(pending ? 1 : 0, organizationId, memberId, version)
      if (write.changes !== 1) fail(503, 'unavailable')
    }
    return pending
  }

  const isCorrectedLegacyLoss = (memberId, version, cause, lostInput) => {
    if (cause !== 'assignment-change') return false
    const targetLost = normalizeLostRights(lostInput)
    const profile = readProfile(memberId)
    const rows = db.prepare(`
      SELECT at, lost_json
      FROM access_ledger_authority_loss
      WHERE organization_id = ? AND member_id = ? AND version = ? AND cause = ?
      ORDER BY id
    `).all(organizationId, memberId, version, cause)
    for (const existing of rows) {
      const info = parseLostRightsRecord(existing.lost_json)
      if (info.explicit) continue
      if (!sameLostRights(info.lost, targetLost)) continue
      if (info.lost.supportSites.length > 0) continue
      const audits = db.prepare(`
        SELECT actor_id, actor_issuer, actor_subject, target_id, version, detail, at
        FROM access_ledger_audit
        WHERE organization_id = ? AND target_id = ? AND version = ?
          AND action = 'access.set'
        ORDER BY id
      `).all(organizationId, memberId, version)
      if (auditProvesLegacySiteOverrecord(
        audits, memberId, version, existing.at, info.lost, memberMap, profile,
      ) !== null) return true
    }
    return false
  }

  const hasMatchingLegacyExpiry = (memberId, version, lost) => {
    const rows = db.prepare(`
      SELECT lost_json
      FROM access_ledger_authority_loss
      WHERE organization_id = ? AND member_id = ? AND version = ? AND cause = 'expiry'
    `).all(organizationId, memberId, version)
    for (const row of rows) {
      const legacy = parseLegacyCanonicalExpiry(row.lost_json)
      if (!legacy) continue
      if (sameArrayValues(legacy.sites, lost.sites) &&
          sameArrayValues(legacy.grants, lost.grants) &&
          sameArrayValues(legacy.devices, lost.devices)) return true
    }
    return false
  }

  const hasMatchingLegacyLoss = (memberId, version, cause, lost) => {
    const rows = db.prepare(`
      SELECT lost_json, legacy_classification
      FROM access_ledger_authority_loss
      WHERE organization_id = ? AND member_id = ? AND version = ? AND cause = ?
      ORDER BY id
    `).all(organizationId, memberId, version, cause)
    for (const row of rows) {
      const record = parseLostRightsRecord(row.lost_json)
      if (row.legacy_classification !== null && row.legacy_classification !== undefined) {
        const classification = parseLegacyClassification(row.legacy_classification)
        if (!classification) continue
        if (!legacyClassificationMatchesLost(record.lost, classification)) continue
        const actual = normalizeLostRights({
          readSites: classification.readSites,
          supportSites: classification.supportSites,
          grants: record.lost.grants,
          devices: record.lost.devices,
        })
        if (sameLostRights(actual, lost)) return true
        continue
      }
      const legacy = parseLegacyCanonicalLoss(row.lost_json)
      if (legacy) {
        if (sameLostRights(legacy, lost)) return true
        continue
      }
      const historical = parseExplicitHistoricalLoss(row.lost_json)
      if (!historical) continue
      if (sameLostRights(historical, lost)) return true
    }
    return false
  }

  const hasRetainedRoleTransitionLoss = (memberId, version, lost, profile) => {
    const rows = db.prepare(`
      SELECT lost_json, at
      FROM access_ledger_authority_loss
      WHERE organization_id = ? AND member_id = ? AND version = ? AND cause = 'assignment-change'
      ORDER BY id
    `).all(organizationId, memberId, version)
    if (rows.length === 0) return false
    const targetLost = normalizeLostRights(lost)
    let audits = null
    for (const row of rows) {
      const record = parseLostRightsRecord(row.lost_json)
      const recordLost = normalizeLostRights(record.lost)
      if (!sameLostRights(recordLost, targetLost)) continue
      if (audits === null) {
        audits = db.prepare(`
          SELECT actor_id, actor_issuer, actor_subject, target_id, version, detail, at
          FROM access_ledger_audit
          WHERE organization_id = ? AND target_id = ? AND version = ?
            AND action = 'access.set'
          ORDER BY id
        `).all(organizationId, memberId, version)
      }
      const retained = auditRoleTransitionRetainedSites(
        audits, memberId, version, row.at, profile, memberMap,
      )
      if (!retained) continue
      if (recordLost.sites.every(site => retained.has(site))) return true
    }
    return false
  }

  const recordLoss = (memberId, version, cause, lostInput, at) => {
    if (typeof memberId !== 'string' || memberId === '') return false
    const lost = normalizeLostRights(lostInput)
    if (!hasLostRights(lost)) return false
    const lostJson = JSON.stringify(lost)
    const storedCause = isCorrectedLegacyLoss(memberId, version, cause, lost)
      ? correctedAssignmentCause
      : cause
    if (storedCause === 'expiry' && hasMatchingLegacyExpiry(memberId, version, lost)) return false
    if (hasMatchingLegacyLoss(memberId, version, storedCause, lost)) return false
    const result = db.prepare(`
      INSERT INTO access_ledger_authority_loss
        (organization_id, member_id, version, cause, lost_json, at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(organization_id, member_id, version, cause, lost_json) DO NOTHING
    `).run(organizationId, memberId, version, storedCause, lostJson, at)
    if (result.changes === 1) {
      reconcilePending(memberId, version)
      return true
    }
    const persisted = db.prepare(`
      SELECT 1 AS present
      FROM access_ledger_authority_loss
      WHERE organization_id = ? AND member_id = ? AND version = ?
        AND cause = ? AND lost_json = ?
      LIMIT 1
    `).get(organizationId, memberId, version, storedCause, lostJson)
    if (!persisted) fail(503, 'unavailable')
    return false
  }

  const hasIdentityInvalidation = (memberId, version) => {
    const row = db.prepare(`
      SELECT 1 AS present
      FROM access_ledger_identity_invalidations
      WHERE organization_id = ? AND member_id = ? AND version = ?
      LIMIT 1
    `).get(organizationId, memberId, version)
    return !!row
  }

  const markIdentityInvalidation = (memberId, version, issuer, subject, at) => {
    const result = db.prepare(`
      INSERT INTO access_ledger_identity_invalidations
        (organization_id, member_id, version, issuer, subject, at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(organization_id, member_id, version, issuer, subject) DO NOTHING
    `).run(organizationId, memberId, version, issuer, subject, at)
    if (result.changes === 1) return
    const persisted = db.prepare(`
      SELECT 1 AS present
      FROM access_ledger_identity_invalidations
      WHERE organization_id = ? AND member_id = ? AND version = ?
        AND issuer = ? AND subject = ?
      LIMIT 1
    `).get(organizationId, memberId, version, issuer, subject)
    if (!persisted) fail(503, 'unavailable')
  }

  const hasIdentityLoss = (memberId, version) => {
    const row = db.prepare(`
      SELECT 1 AS present
      FROM access_ledger_authority_loss
      WHERE organization_id = ? AND member_id = ? AND version = ? AND cause = 'identity-change'
      LIMIT 1
    `).get(organizationId, memberId, version)
    return !!row
  }

  const eligibleSites = member => {
    if (member.role === 'admin') return siteList.map(site => site.id)
    return member.sites.filter(id => siteIds.has(id))
  }

  const readProfile = id => {
    if (!id) return null
    const row = db.prepare(`
      SELECT role, sites_json, devices_json, grants_json, until, version,
             issuer, subject, pending_revocation
      FROM access_ledger_assignments
      WHERE organization_id = ? AND member_id = ?
    `).get(organizationId, id)
    return row ? parseStoredProfile(row) : null
  }

  const quarantinePins = (profile, memberId, pinIds, trimSitesTo = null) => {
    const removed = new Set(pinIds)
    const remaining = profile.devices.filter(pin => !removed.has(pin.id))
    const devicesChanged = remaining.length !== profile.devices.length
    const sitesChanged = Array.isArray(trimSitesTo) && (
      trimSitesTo.length !== profile.sites.length ||
      trimSitesTo.some((site, index) => site !== profile.sites[index])
    )
    if (!devicesChanged && !sitesChanged) return
    const nextSites = sitesChanged ? [...trimSitesTo] : profile.sites
    const nextDevices = devicesChanged ? remaining : profile.devices
    const write = db.prepare(`
      UPDATE access_ledger_assignments
      SET sites_json = ?, devices_json = ?
      WHERE organization_id = ? AND member_id = ? AND version = ?
    `).run(
      JSON.stringify(nextSites), JSON.stringify(nextDevices),
      organizationId, memberId, profile.version,
    )
    if (write.changes !== 1) fail(503, 'unavailable')
    if (devicesChanged) profile.devices = nextDevices
    if (sitesChanged) profile.sites = nextSites
  }

  const siteRights = (role, grants, sites) => {
    const list = Array.isArray(sites) ? sites : []
    const hasReports = role === 'delegate' && Array.isArray(grants) && grants.includes('reports')
    const hasSupport = role === 'delegate' && Array.isArray(grants) && grants.includes('support')
    const readsSites = role === 'viewer' || role === 'employee' || hasReports ||
      (role === 'delegate' && !hasSupport)
    return {
      readSites: readsSites ? [...list] : [],
      supportSites: hasSupport ? [...list] : [],
    }
  }

  const configurationNarrowingLoss = (profile, removedSites, removedPins) => {
    const rights = siteRights(profile.role, profile.grants, removedSites)
    return {
      readSites: rights.readSites,
      supportSites: rights.supportSites,
      grants: [],
      devices: removedPins,
    }
  }

  const evaluateProfile = (profile, now, active, allowedSites, memberId) => {
    const allowed = new Set(allowedSites)
    const currentSites = profile.sites.filter(id => allowed.has(id))
    const disabled = () => disabledDto(profile.version, profile.until, profile.pending)

    const removedSites = profile.sites.filter(id => !allowed.has(id))
    const removedPins = profile.role === 'employee'
      ? profile.devices.filter(pin => !allowed.has(pin.site)).map(pin => pin.id)
      : []
    if (removedSites.length > 0 || removedPins.length > 0) {
      recordLoss(memberId, profile.version, 'assignment-change',
        configurationNarrowingLoss(profile, removedSites, removedPins), now)
      quarantinePins(
        profile,
        memberId,
        removedPins,
        currentSites,
      )
      profile.pending = reconcilePending(memberId, profile.version)
    }

    if (profile.until !== null && now >= profile.until) {
      const rights = siteRights(profile.role, profile.grants, currentSites)
      recordLoss(memberId, profile.version, 'expiry', {
        readSites: rights.readSites,
        supportSites: rights.supportSites,
        grants: profile.role === 'delegate' ? profile.grants : [],
        devices: profile.role === 'employee' ? matchedDeviceIds(profile, active, currentSites) : [],
      }, now)
      profile.pending = reconcilePending(memberId, profile.version)
      return disabled()
    }
    if (profile.role === 'viewer') {
      return dto('viewer', currentSites, [], [], profile.version, profile.until, profile.pending)
    }
    if (profile.role === 'delegate') {
      return dto('delegate', currentSites, [], profile.grants, profile.version, profile.until, profile.pending)
    }
    if (profile.role === 'employee') {
      const siteSet = new Set(currentSites)
      const assigned = []
      const invalidPins = []
      for (const pin of profile.devices) {
        if (!siteSet.has(pin.site)) {
          if (allowed.has(pin.site)) invalidPins.push(pin.id)
          continue
        }
        if (pinMatches(pin, active)) {
          assigned.push(pin.id)
        } else {
          invalidPins.push(pin.id)
        }
      }
      if (invalidPins.length > 0) {
        for (const pinId of invalidPins) {
          recordLoss(memberId, profile.version, 'binding-change', {
            readSites: [],
            supportSites: [],
            grants: [],
            devices: [pinId],
          }, now)
        }
        quarantinePins(profile, memberId, invalidPins)
        profile.pending = reconcilePending(memberId, profile.version)
      }
      return dto('employee', currentSites, assigned, [], profile.version, profile.until, profile.pending)
    }
    return disabled()
  }

  const recordIdentityLoss = (profile, now, memberId, getActive = readActiveSnapshot) => {
    const sites = [...profile.sites]
    const rights = siteRights(profile.role, profile.grants, sites)
    const active = typeof getActive === 'function' ? getActive() : null
    recordLoss(memberId, profile.version, 'identity-change', {
      readSites: rights.readSites,
      supportSites: rights.supportSites,
      grants: profile.role === 'delegate' ? profile.grants : [],
      devices: profile.role === 'employee' && profile.devices.length > 0
        ? matchedDeviceIds(profile, active, sites)
        : [],
    }, now)
  }

  const resolveInternal = (memberInput, now) => {
    const parsed = parseMemberInput(memberInput)
    const configured = parsed.id ? memberMap.get(parsed.id) : undefined
    const profile = parsed.id ? readProfile(parsed.id) : null

    if (!parsed.id || parsed.malformed) {
      return { dto: disabledDto(profile?.version ?? 0, profile?.until ?? null, profile?.pending ?? false), configured, identity: null, profile }
    }
    if (!configured) {
      if (profile && profile.valid) {
        profile.pending = withTransaction(() => {
          markIdentityInvalidation(parsed.id, profile.version, profile.issuer, profile.subject, now)
          if (!hasIdentityLoss(parsed.id, profile.version)) {
            recordIdentityLoss(profile, now, parsed.id)
          }
          return reconcilePending(parsed.id, profile.version)
        })
      }
      return {
        dto: disabledDto(profile?.version ?? 0, profile?.until ?? null, profile?.pending ?? false),
        configured: null,
        identity: null,
        profile,
      }
    }

    const identity = parsed.auth ?? { issuer: configured.issuer, subject: configured.subject }

    if (configured.role === 'admin') {
      if (identity.issuer !== configured.issuer || identity.subject !== configured.subject) {
        return {
          dto: disabledDto(profile?.version ?? 0, profile?.until ?? null, profile?.pending ?? false),
          configured,
          identity,
          profile,
        }
      }
      const result = dto('admin', siteList.map(site => site.id), [], [], 0, null, false)
      return { dto: result, configured, identity, profile }
    }

    const allowedSites = eligibleSites(configured)
    if (!profile) {
      if (identity.issuer !== configured.issuer || identity.subject !== configured.subject) {
        return { dto: disabledDto(0, null, false), configured, identity, profile: null }
      }
      const result = dto('viewer', allowedSites, [], [], 0, null, false)
      return { dto: result, configured, identity, profile: null }
    }
    if (!profile.valid) {
      const result = disabledDto(profile.version, null, profile.pending)
      return { dto: result, configured, identity, profile }
    }

    const configuredMismatch =
      profile.issuer !== configured.issuer || profile.subject !== configured.subject
    if (configuredMismatch || hasIdentityInvalidation(configured.id, profile.version)) {
      const pending = withTransaction(() => {
        if (configuredMismatch) {
          markIdentityInvalidation(configured.id, profile.version, profile.issuer, profile.subject, now)
        }
        if (!hasIdentityLoss(configured.id, profile.version)) {
          recordIdentityLoss(profile, now, configured.id)
        }
        return reconcilePending(configured.id, profile.version)
      })
      profile.pending = pending
      return { dto: disabledDto(profile.version, profile.until, pending), configured, identity, profile }
    }

    if (identity.issuer !== configured.issuer || identity.subject !== configured.subject) {
      const pending = reconcilePending(configured.id, profile.version)
      profile.pending = pending
      return { dto: disabledDto(profile.version, profile.until, pending), configured, identity, profile }
    }

    const pending = reconcilePending(configured.id, profile.version)
    profile.pending = pending
    const active = snapshot()
    const result = withTransaction(() => evaluateProfile(profile, now, active, allowedSites, configured.id))
    return { dto: result, configured, identity, profile }
  }

  const memberRevocationEvents = (configured, profile, resultVersion) => {
    if (!profile || !profile.valid) return null
    if (resultVersion !== profile.version) return null
    if (typeof configured.issuer !== 'string' || configured.issuer === '' ||
        typeof configured.subject !== 'string' || configured.subject === '') return null
    if (configured.issuer !== profile.issuer || configured.subject !== profile.subject) return null
    if (hasIdentityInvalidation(configured.id, profile.version)) return null
    const rows = db.prepare(`
      SELECT id, version, cause, lost_json, at, legacy_classification
      FROM access_ledger_authority_loss
      WHERE organization_id = ? AND member_id = ? AND version = ?
        AND cause IN (?, ?, ?, ?, ?, ?)
        AND typeof(at) = 'integer'
        AND at >= 0 AND at <= ?
      ORDER BY id DESC
      LIMIT ?
    `).all(
      organizationId, configured.id, profile.version,
      'assignment-change', correctedAssignmentCause, configShrinkAssignmentCause,
      'binding-change', 'expiry', 'identity-change',
      maxRevocationEventTime, revocationEventsLookup,
    )
    const events = []
    for (const row of rows) {
      if (events.length >= revocationEventsLimit) break
      if (!Number.isSafeInteger(row.at) || row.at < 0 || row.at > maxRevocationEventTime) continue
      if (!Number.isSafeInteger(row.version) || row.version !== profile.version) continue
      const cause = row.cause === correctedAssignmentCause || row.cause === configShrinkAssignmentCause
        ? 'assignment-change'
        : row.cause
      if (!revocationEventCauses.includes(cause)) continue
      const counts = revocationEventCounts(row)
      if (!counts) continue
      events.push({
        at: row.at,
        version: row.version,
        cause,
        siteCount: counts.siteCount,
        deviceCount: counts.deviceCount,
        grantCount: counts.grantCount,
      })
    }
    return events.length > 0 ? events : null
  }

  const hasPendingProjection = () => !!db.prepare(`
    SELECT 1 AS pending
    FROM access_ledger_projection_outbox
    WHERE organization_id = ?
    LIMIT 1
  `).get(organizationId)

  const buildList = now => {
    const memberList = []
    for (const configured of memberMap.values()) {
      const state = resolveInternal({ id: configured.id, issuer: configured.issuer, subject: configured.subject }, now)
      const result = state.dto
      const entry = {
        id: configured.id,
        label: configured.label,
        email: configured.email,
        team: configured.team,
        role: result.role,
        sites: result.sites,
        devices: result.devices,
        until: result.until,
        version: result.version,
        grants: result.grants,
        pendingRevocation: result.pendingRevocation,
        configuredSites: eligibleSites(configured),
      }
      const revocationEvents = memberRevocationEvents(configured, state.profile, result.version)
      if (revocationEvents) entry.revocationEvents = revocationEvents
      memberList.push(entry)
    }
    const active = snapshot()
    const deviceList = []
    for (const [id, entry] of active) {
      deviceList.push({
        id,
        name: entry.config.name,
        site: entry.active.site,
        generation: entry.active.generation,
      })
    }
    const list = {
      members: memberList,
      sites: siteList.map(site => ({ id: site.id, label: site.label })),
      devices: deviceList,
    }
    if (hasPendingProjection()) list.auditProjectionPending = true
    return list
  }

  const setAccess = (actorState, payload, now) => {
    if (!isPlainObject(payload)) fail(400, 'invalid-access-payload')
    const keys = Reflect.ownKeys(payload)
    if (keys.length !== setFields.length || !setFields.every(key => Object.hasOwn(payload, key))) {
      fail(400, 'invalid-access-payload')
    }

    const { id, version, role } = payload
    if (typeof id !== 'string' || id === '') fail(400, 'invalid-access-payload')
    if (!Number.isSafeInteger(version) || version < 0) fail(400, 'invalid-access-payload')
    if (!assignableRoles.includes(role)) fail(400, 'invalid-access-payload')

    const actor = actorState.configured
    if (id === actor.id) fail(403, 'access-self-change')
    const target = memberMap.get(id)
    if (!target) fail(404, 'access-member-not-found')
    if (target.role === 'admin') fail(403, 'access-admin-immutable')

    const allowedSites = new Set(eligibleSites(target))
    if (!Array.isArray(payload.sites)) fail(400, 'invalid-access-payload')
    const sitesInput = []
    const seenSites = new Set()
    for (const site of payload.sites) {
      if (typeof site !== 'string' || site === '' || seenSites.has(site) || !allowedSites.has(site)) {
        fail(400, 'invalid-access-scope')
      }
      seenSites.add(site)
      sitesInput.push(site)
    }

    const { until } = payload
    if (until !== null && (!Number.isSafeInteger(until) || until < 0)) fail(400, 'invalid-access-payload')
    if (until !== null && until <= now) fail(400, 'invalid-access-until')
    if (role === 'delegate' && until === null) fail(400, 'invalid-access-until')

    if (!Array.isArray(payload.grants)) fail(400, 'invalid-access-payload')
    const grantsInput = []
    const seenGrants = new Set()
    for (const grant of payload.grants) {
      if (typeof grant !== 'string' || !delegateGrants.includes(grant) || seenGrants.has(grant)) {
        fail(400, 'invalid-access-scope')
      }
      seenGrants.add(grant)
      grantsInput.push(grant)
    }
    if (role !== 'delegate' && grantsInput.length > 0) fail(400, 'invalid-access-scope')

    if (!Array.isArray(payload.devices)) fail(400, 'invalid-access-payload')
    const deviceInputs = []
    const seenDevices = new Set()
    for (const item of payload.devices) {
      if (!isPlainObject(item)) fail(400, 'invalid-access-payload')
      const itemKeys = Reflect.ownKeys(item)
      if (itemKeys.length !== 2 || !Object.hasOwn(item, 'id') || !Object.hasOwn(item, 'generation')) {
        fail(400, 'invalid-access-payload')
      }
      if (typeof item.id !== 'string' || item.id === '' ||
          !Number.isSafeInteger(item.generation) || item.generation < 1 ||
          seenDevices.has(item.id)) {
        fail(400, 'invalid-access-payload')
      }
      seenDevices.add(item.id)
      deviceInputs.push({ id: item.id, generation: item.generation })
    }
    if (role !== 'employee' && deviceInputs.length > 0) fail(400, 'invalid-access-scope')
    if (role === 'disabled' && (sitesInput.length > 0 || deviceInputs.length > 0 || grantsInput.length > 0)) {
      fail(400, 'invalid-access-scope')
    }

    const previous = resolveInternal({ id: target.id, issuer: target.issuer, subject: target.subject }, now).dto
    if (previous.version !== version) fail(409, 'access-version-conflict')

    const active = snapshot()
    const pins = []
    const siteSet = new Set(sitesInput)
    for (const input of deviceInputs) {
      const entry = active.get(input.id)
      if (!entry) fail(409, 'access-device-inactive')
      const current = entry.active
      if (current.generation !== input.generation) fail(409, 'access-device-conflict')
      if (!siteSet.has(current.site)) fail(400, 'invalid-access-scope')
      pins.push({
        id: current.id,
        site: current.site,
        generation: current.generation,
        binding: current.binding,
        fingerprint: current.fingerprint,
      })
    }

    const nextVersion = previous.version + 1
    const profile = {
      valid: true,
      role,
      sites: sitesInput,
      devices: pins,
      grants: grantsInput,
      until,
      version: nextVersion,
      issuer: target.issuer,
      subject: target.subject,
      pending: false,
    }
    const nextEffective = evaluateProfile(profile, now, active, [...allowedSites], target.id)
    const lostRights = lostRightsBetween(previous, nextEffective)
    const pending = previous.pendingRevocation || hasLostRights(lostRights)
    profile.pending = pending

    withTransaction(() => {
      const assignmentWrite = db.prepare(`
        INSERT INTO access_ledger_assignments
          (organization_id, member_id, role, sites_json, devices_json, grants_json,
           until, version, issuer, subject, pending_revocation)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(organization_id, member_id) DO UPDATE SET
          role = excluded.role,
          sites_json = excluded.sites_json,
          devices_json = excluded.devices_json,
          grants_json = excluded.grants_json,
          until = excluded.until,
          version = excluded.version,
          issuer = excluded.issuer,
          subject = excluded.subject,
          pending_revocation = excluded.pending_revocation
      `).run(
        organizationId, target.id, role, JSON.stringify(sitesInput), JSON.stringify(pins),
        JSON.stringify(grantsInput), until, nextVersion, target.issuer, target.subject, pending ? 1 : 0,
      )
      if (assignmentWrite.changes !== 1) fail(503, 'unavailable')
      recordLoss(target.id, nextVersion, 'assignment-change', lostRights, now)
      const finalPending = reconcilePending(target.id, nextVersion)

      const detail = JSON.stringify({
        before: {
          role: previous.role,
          sites: previous.sites,
          devices: previous.devices,
          grants: previous.grants,
          until: previous.until,
          version: previous.version,
          pendingRevocation: previous.pendingRevocation,
        },
        requested: {
          role,
          sites: sitesInput,
          devices: deviceInputs,
          grants: grantsInput,
          until,
        },
        after: {
          role: nextEffective.role,
          sites: nextEffective.sites,
          devices: nextEffective.devices,
          grants: nextEffective.grants,
          until: nextEffective.until,
          version: nextVersion,
          pendingRevocation: finalPending,
        },
      })
      const auditWrite = db.prepare(`
        INSERT INTO access_ledger_audit
          (organization_id, actor_id, actor_issuer, actor_subject, action,
           target_id, version, detail, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        organizationId, actor.id, actor.issuer, actor.subject, 'access.set',
        target.id, nextVersion, detail, now,
      )
      if (auditWrite.changes !== 1) fail(503, 'unavailable')
      const auditId = normalizeAuditId(auditWrite.lastInsertRowid)
      if (auditId === null) fail(503, 'unavailable')
      const projectionId = randomUUID()
      if (!projectionIdPattern.test(projectionId)) fail(503, 'unavailable')
      const outboxWrite = db.prepare(`
        INSERT INTO access_ledger_projection_outbox (id, organization_id, projection_id)
        VALUES (?, ?, ?)
      `).run(auditId, organizationId, projectionId)
      if (outboxWrite.changes !== 1) fail(503, 'unavailable')
    })

    return buildList(now)
  }

  const execute = (memberInput, action, payload, nowInput) => {
    const now = normalizeNow(nowInput)
    if (!['access.self', 'access.list', 'access.set'].includes(action)) {
      fail(400, 'invalid-access-action')
    }
    if (action === 'access.self') {
      if (!isEmptyPayload(payload)) fail(400, 'invalid-access-payload')
      return resolveInternal(memberInput, now).dto
    }

    const actorState = resolveInternal(memberInput, now)
    if (!actorState.configured || actorState.dto.role !== 'admin') fail(403, 'access-denied')

    if (action === 'access.list') {
      if (!isEmptyPayload(payload)) fail(400, 'invalid-access-payload')
      return buildList(now)
    }
    return setAccess(actorState, payload, now)
  }

  const authorityLossHistory = memberId => {
    const rows = typeof memberId === 'string' && memberId !== ''
      ? db.prepare(`
          SELECT member_id, version, cause, lost_json, at
          FROM access_ledger_authority_loss
          WHERE organization_id = ? AND member_id = ?
          ORDER BY id
        `).all(organizationId, memberId)
      : db.prepare(`
          SELECT member_id, version, cause, lost_json, at
          FROM access_ledger_authority_loss
          WHERE organization_id = ?
          ORDER BY id
        `).all(organizationId)
    return rows.map(row => {
      const lost = parseLostRights(row.lost_json)
      return {
        memberId: row.member_id,
        version: row.version,
        cause: row.cause,
        lostRights: { sites: lost.sites, grants: lost.grants, devices: lost.devices },
        at: row.at,
      }
    })
  }

  const confirmRevocation = (payload, now = Date.now()) => {
    const currentNow = normalizeNow(now)
    if (!isPlainObject(payload)) fail(400, 'invalid-revocation-receipt')
    const fields = ['id', 'version', 'receiptId', 'at']
    const keys = Reflect.ownKeys(payload)
    if (keys.length !== fields.length || !fields.every(key => Object.hasOwn(payload, key))) {
      fail(400, 'invalid-revocation-receipt')
    }
    const { id, version, receiptId, at } = payload
    if (typeof id !== 'string' || id.trim() === '' ||
        typeof receiptId !== 'string' || receiptId.trim() === '' ||
        !Number.isSafeInteger(version) || version < 1 ||
        !Number.isSafeInteger(at) || at < 0 || at > currentNow) {
      fail(400, 'invalid-revocation-receipt')
    }
    const profile = readProfile(id)
    if (!profile) fail(409, 'access-revocation-not-pending')
    const existing = db.prepare(`
      SELECT member_id, version, confirmed_at, loss_cutoff
      FROM access_ledger_revocation_receipts
      WHERE organization_id = ? AND receipt_id = ?
    `).get(organizationId, receiptId)
    if (existing) {
      if (existing.member_id === id && existing.confirmed_at === at) {
        const resolved = resolveInternal({ id }, currentNow).dto
        if (existing.version === version && profile.version === version) {
          const lastLoss = latestLossId(id)
          if (lastLoss !== null && existing.loss_cutoff < lastLoss) fail(409, 'access-receipt-stale')
          return resolved
        }
      }
      fail(409, 'access-receipt-stale')
    }
    if (!profile.valid) fail(409, 'access-revocation-not-pending')
    if (profile.version !== version) fail(409, 'access-version-conflict')
    const lastLoss = latestLossAt(id)
    if (lastLoss !== null && at < lastLoss) fail(409, 'access-receipt-stale')
    const pending = profile.pending || hasUnconfirmedLoss(id, version)
    if (!pending) fail(409, 'access-revocation-not-pending')
    const cutoff = latestLossId(id) ?? 0
    return withTransaction(() => {
      const update = db.prepare(`
        UPDATE access_ledger_assignments
        SET pending_revocation = 0
        WHERE organization_id = ? AND member_id = ? AND version = ?
      `).run(organizationId, id, version)
      if (update.changes !== 1) fail(409, 'access-version-conflict')
      const receiptWrite = db.prepare(`
        INSERT INTO access_ledger_revocation_receipts
          (organization_id, receipt_id, member_id, version, confirmed_at, loss_cutoff)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(organizationId, receiptId, id, version, at, cutoff)
      if (receiptWrite.changes !== 1) fail(503, 'unavailable')
      return resolveInternal({ id }, currentNow).dto
    })
  }

  const readAccessAuditEvidence = id => {
    const row = db.prepare(`
      SELECT id, organization_id, actor_id, actor_issuer, actor_subject, action, at
      FROM access_ledger_audit
      WHERE id = ? AND organization_id = ?
    `).get(id, organizationId)
    if (!row) return null
    const evidence = auditEvidence({
      id: row.id,
      queueOrg: organizationId,
      auditOrg: row.organization_id,
      actorId: row.actor_id,
      actorIssuer: row.actor_issuer,
      actorSubject: row.actor_subject,
      action: row.action,
      at: row.at,
    }, organizationId)
    if (!evidence) return null
    return { id: row.id, org: organizationId, actorKey: evidence.actorKey, at: evidence.at }
  }

  const pendingAccessAudits = (requestedOrganizationId, limitInput) => {
    if (typeof requestedOrganizationId !== 'string' || requestedOrganizationId !== organizationId) {
      return []
    }
    let limit = limitInput === undefined ? auditProjectionReadLimit : limitInput
    if (!Number.isSafeInteger(limit) || limit < 0) fail(400, 'invalid-access-audit-limit')
    if (limit > auditProjectionReadLimit) limit = auditProjectionReadLimit
    if (limit === 0) return []
    const rows = db.prepare(`
      SELECT o.id AS id, o.organization_id AS queue_org, o.projection_id AS projection_id,
        a.organization_id AS audit_org, a.actor_id AS actor_id, a.actor_issuer AS actor_issuer,
        a.actor_subject AS actor_subject, a.action AS action, a.at AS at
      FROM access_ledger_projection_outbox AS o
      LEFT JOIN access_ledger_audit AS a ON a.id = o.id
      WHERE o.organization_id = ?
      ORDER BY o.id ASC
      LIMIT ?
    `).all(organizationId, limit)
    return rows.map(row => {
      const evidence = auditEvidence({
        id: row.id,
        queueOrg: row.queue_org,
        auditOrg: row.audit_org,
        actorId: row.actor_id,
        actorIssuer: row.actor_issuer,
        actorSubject: row.actor_subject,
        action: row.action,
        at: row.at,
      }, organizationId)
      if (!evidence || typeof row.projection_id !== 'string' ||
          !projectionIdPattern.test(row.projection_id)) {
        fail(503, 'audit-projection-pending')
      }
      return {
        id: row.id,
        projectionId: row.projection_id,
        org: organizationId,
        actorKey: evidence.actorKey,
        at: evidence.at,
      }
    })
  }

  const acknowledgeAccessAudits = (requestedOrganizationId, items) => {
    if (typeof requestedOrganizationId !== 'string' || requestedOrganizationId !== organizationId) {
      fail(403, 'forbidden')
    }
    if (!Array.isArray(items) || items.length > auditProjectionBatchLimit) {
      fail(400, 'invalid-access-audit-ack')
    }
    const parsed = items.map(item => parseAccessAuditAckItem(item))
    for (const item of parsed) {
      if (item.org !== organizationId) fail(400, 'invalid-access-audit-ack')
    }
    return withTransaction(() => {
      for (const item of parsed) {
        const evidence = readAccessAuditEvidence(item.id)
        if (!evidence) fail(503, 'audit-projection-pending')
        if (evidence.org !== item.org || evidence.actorKey !== item.actorKey ||
            evidence.at !== item.at) {
          fail(409, 'access-audit-conflict')
        }
        const alreadyAcked = db.prepare(`
          SELECT 1 AS present
          FROM access_ledger_projection_acks
          WHERE organization_id = ? AND audit_id = ? AND projection_id = ?
        `).get(organizationId, item.id, item.projectionId)
        if (alreadyAcked) continue
        const pending = db.prepare(`
          SELECT organization_id, projection_id
          FROM access_ledger_projection_outbox
          WHERE organization_id = ? AND id = ?
        `).get(organizationId, item.id)
        if (!pending) fail(409, 'access-audit-not-pending')
        if (pending.organization_id !== organizationId ||
            pending.projection_id !== item.projectionId) {
          fail(409, 'access-audit-conflict')
        }
        const removed = db.prepare(`
          DELETE FROM access_ledger_projection_outbox
          WHERE organization_id = ? AND id = ? AND projection_id = ?
        `).run(organizationId, item.id, item.projectionId)
        if (removed.changes !== 1) fail(503, 'unavailable')
        const remaining = db.prepare(`
          SELECT 1 AS present
          FROM access_ledger_projection_outbox
          WHERE organization_id = ? AND id = ?
        `).get(organizationId, item.id)
        if (remaining) fail(503, 'unavailable')
        const recorded = db.prepare(`
          INSERT INTO access_ledger_projection_acks (organization_id, audit_id, projection_id)
          VALUES (?, ?, ?)
        `).run(organizationId, item.id, item.projectionId)
        if (recorded.changes !== 1) fail(503, 'unavailable')
      }
      return true
    })
  }

  const sweepProfiles = () => {
    const rows = db.prepare(`
      SELECT member_id
      FROM access_ledger_assignments
      WHERE organization_id = ?
    `).all(organizationId)
    const stamp = Date.now()
    let activeState = null
    let activeLoaded = false
    const getActive = () => {
      if (!activeLoaded) {
        activeState = readActiveSnapshot()
        activeLoaded = true
      }
      return activeState
    }
    withTransaction(() => {
      for (const row of rows) {
        const memberId = row.member_id
        const configured = memberMap.get(memberId)
        const profile = readProfile(memberId)
        if (!profile || !profile.valid) continue
        const removed = !configured
        const mismatched = !!configured && (
          configured.issuer !== profile.issuer || configured.subject !== profile.subject
        )
        const invalidated = hasIdentityInvalidation(memberId, profile.version)
        if (removed || mismatched || invalidated) {
          markIdentityInvalidation(memberId, profile.version, profile.issuer, profile.subject, stamp)
          if (!hasIdentityLoss(memberId, profile.version)) {
            recordIdentityLoss(profile, stamp, memberId, getActive)
          }
          reconcilePending(memberId, profile.version)
          continue
        }

        const allowed = new Set(eligibleSites(configured))
        let changed = false

        const legacyPins = new Set()
        const legacySites = new Set()
        const legacyCoverage = []
        const lossRows = db.prepare(`
          SELECT id, cause, lost_json, at, legacy_classification
          FROM access_ledger_authority_loss
          WHERE organization_id = ? AND member_id = ? AND version = ?
            AND cause IN ('binding-change', 'assignment-change', ?)
        `).all(organizationId, memberId, profile.version, configShrinkAssignmentCause)
        let legacyAudits = null
        const loadLegacyAudits = () => {
          if (legacyAudits === null) {
            legacyAudits = db.prepare(`
              SELECT actor_id, actor_issuer, actor_subject, target_id, version, detail, at
              FROM access_ledger_audit
              WHERE organization_id = ? AND target_id = ? AND version = ?
                AND action = 'access.set'
              ORDER BY id
            `).all(organizationId, memberId, profile.version)
          }
          return legacyAudits
        }
        const rightsProbe = siteRights(profile.role, profile.grants, ['probe'])
        const readsSites = rightsProbe.readSites.length > 0
        const supportsSites = rightsProbe.supportSites.length > 0
        for (const lossRow of lossRows) {
          const { lost, explicit } = parseLostRightsRecord(lossRow.lost_json)
          for (const pinId of lost.devices) legacyPins.add(pinId)
          if (lossRow.cause !== 'assignment-change') continue
          const persisted = parseLegacyClassification(lossRow.legacy_classification)
          if (persisted) {
            for (const site of persisted.removedSites) legacySites.add(site)
            if (persisted.removedSites.length > 0) {
              legacyCoverage.push({
                sites: new Set(persisted.removedSites),
                readSites: new Set(persisted.readSites),
                supportSites: new Set(persisted.supportSites),
              })
            }
            continue
          }
          if (explicit) continue
          const proof = auditProvesLegacySiteOverrecord(
            loadLegacyAudits(), memberId, profile.version, lossRow.at, lost, memberMap, profile,
          )
          if (proof) {
            const classification = {
              readSites: proof.readSites,
              supportSites: proof.supportSites,
              removedSites: [...proof.lostSites].sort(),
            }
            for (const site of classification.removedSites) legacySites.add(site)
            if (classification.removedSites.length > 0) {
              legacyCoverage.push({
                sites: new Set(classification.removedSites),
                readSites: new Set(classification.readSites),
                supportSites: new Set(classification.supportSites),
              })
            }
            const classificationWrite = db.prepare(`
              UPDATE access_ledger_authority_loss
              SET legacy_classification = ?
              WHERE organization_id = ? AND id = ?
            `).run(JSON.stringify(classification), organizationId, lossRow.id)
            if (classificationWrite.changes !== 1) fail(503, 'unavailable')
            continue
          }
          if (lost.grants.length > 0 && (readsSites || supportsSites)) {
            // A grant change can drop site rights while the remaining explicit
            // grants still keep those sites active; retain them.
            continue
          }
          const retainedDevice = profile.role === 'employee' &&
            lost.devices.some(pinId => profile.devices.some(pin => pin.id === pinId))
          const transitionRetentionApplies = profile.role === 'employee' ||
            (profile.role === 'delegate' && readsSites)
          const retainedSites = transitionRetentionApplies
            ? auditRoleTransitionRetainedSites(
              loadLegacyAudits(), memberId, profile.version, lossRow.at, profile, memberMap,
            )
            : null
          let confirmedSites = []
          if (profile.role === 'employee') {
            if (retainedSites) {
              confirmedSites = lost.sites.filter(site => !retainedSites.has(site))
            } else if (lost.grants.length === 0) {
              confirmedSites = lost.sites
            }
          } else if (retainedSites) {
            confirmedSites = lost.sites.filter(site => !retainedSites.has(site))
          } else if (readsSites || supportsSites || retainedDevice) {
            confirmedSites = lost.sites
          }
          if (confirmedSites.length > 0) {
            for (const site of confirmedSites) legacySites.add(site)
            legacyCoverage.push({
              sites: new Set(confirmedSites),
              readSites: new Set(lost.readSites),
              supportSites: new Set(lost.supportSites),
            })
          }
        }

        const legacyCoversSite = site => {
          const rights = siteRights(profile.role, profile.grants, [site])
          for (const entry of legacyCoverage) {
            if (!entry.sites.has(site)) continue
            if (!rights.readSites.every(id => entry.readSites.has(id))) continue
            if (!rights.supportSites.every(id => entry.supportSites.has(id))) continue
            return true
          }
          return false
        }
        const absentSites = profile.sites.filter(id => !allowed.has(id))
        const newSites = absentSites.filter(site => !legacyCoversSite(site))
        const removedPins = profile.role === 'employee'
          ? profile.devices.filter(pin => !allowed.has(pin.site)).map(pin => pin.id)
          : []
        const newPins = removedPins.filter(pinId => !legacyPins.has(pinId))
        if (newSites.length > 0 || newPins.length > 0) {
          const configurationLoss = configurationNarrowingLoss(profile, newSites, newPins)
          const recorded = recordLoss(
            memberId, profile.version, 'assignment-change', configurationLoss, stamp,
          )
          if (!recorded &&
              hasRetainedRoleTransitionLoss(memberId, profile.version, configurationLoss, profile)) {
            recordLoss(
              memberId, profile.version, configShrinkAssignmentCause, configurationLoss, stamp,
            )
          }
          changed = true
        }
        const pinsToRemove = profile.role === 'employee'
          ? profile.devices
            .filter(pin => !allowed.has(pin.site) || legacyPins.has(pin.id))
            .map(pin => pin.id)
          : []
        const keptSites = profile.sites
          .filter(site => allowed.has(site) && !legacySites.has(site))
        if (pinsToRemove.length > 0 || keptSites.length !== profile.sites.length) {
          quarantinePins(profile, memberId, pinsToRemove, keptSites)
          changed = true
        }

        if (profile.role === 'employee' && profile.devices.length > 0) {
          const active = getActive()
          if (active) {
            const invalidPins = profile.devices
              .filter(pin => !pinMatches(pin, active))
              .map(pin => pin.id)
            if (invalidPins.length > 0) {
              for (const pinId of invalidPins) {
                recordLoss(memberId, profile.version, 'binding-change', {
                  readSites: [],
                  supportSites: [],
                  grants: [],
                  devices: [pinId],
                }, stamp)
              }
              quarantinePins(profile, memberId, invalidPins)
              changed = true
            }
          }
        }
        if (changed) reconcilePending(memberId, profile.version)
      }
    })
  }

  sweepProfiles()

  return {
    resolve(memberInput, nowInput) {
      return resolveInternal(memberInput, normalizeNow(nowInput)).dto
    },
    execute,
    authorityLossHistory,
    confirmRevocation,
    pendingAccessAudits,
    acknowledgeAccessAudits,
  }
}

function normalizeAuditId(value) {
  if (typeof value === 'bigint') {
    if (value <= 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null
    return Number(value)
  }
  if (!Number.isSafeInteger(value) || value < 1) return null
  return value
}

function sha256ActorKey(id, issuer, subject) {
  return createHash('sha256').update(JSON.stringify([id, issuer, subject])).digest('hex')
}

function auditEvidence(row, organizationId) {
  if (!row || !Number.isSafeInteger(row.id) || row.id < 1 ||
      row.queueOrg !== organizationId || row.auditOrg !== organizationId ||
      row.action !== 'access.set' ||
      typeof row.actorId !== 'string' || row.actorId === '' ||
      typeof row.actorIssuer !== 'string' || row.actorIssuer === '' ||
      typeof row.actorSubject !== 'string' || row.actorSubject === '' ||
      !Number.isSafeInteger(row.at) || row.at < 0) return null
  return {
    actorKey: sha256ActorKey(row.actorId, row.actorIssuer, row.actorSubject),
    at: row.at,
  }
}

function parseAccessAuditAckItem(item) {
  if (!isPlainObject(item)) fail(400, 'invalid-access-audit-ack')
  const keys = Reflect.ownKeys(item)
  if (keys.length !== auditAckFields.length ||
      !auditAckFields.every(key => Object.hasOwn(item, key))) {
    fail(400, 'invalid-access-audit-ack')
  }
  const { id, projectionId, org, actorKey, at } = item
  if (!Number.isSafeInteger(id) || id < 1 ||
      typeof projectionId !== 'string' || !projectionIdPattern.test(projectionId) ||
      typeof org !== 'string' || org === '' ||
      typeof actorKey !== 'string' || !actorKeyPattern.test(actorKey) ||
      !Number.isSafeInteger(at) || at < 0) {
    fail(400, 'invalid-access-audit-ack')
  }
  return { id, projectionId, org, actorKey, at }
}

function dto(role, sites, devices, grants, version, until, pendingRevocation) {
  return { role, sites, devices, grants, version, until, pendingRevocation }
}

function disabledDto(version, until, pendingRevocation) {
  return dto('disabled', [], [], [], version, until, pendingRevocation)
}

function normalizeNow(value) {
  if (value === undefined || value === null) return Date.now()
  if (!Number.isSafeInteger(value) || value < 0) fail(400, 'invalid-now')
  return value
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
}

function isEmptyPayload(payload) {
  if (payload === undefined) return true
  return isPlainObject(payload) && Reflect.ownKeys(payload).length === 0
}

function rawEntries(input) {
  if (input instanceof Map) return [...input.entries()]
  if (Array.isArray(input)) {
    return input.map(value => [typeof value === 'string' ? value : value?.id, value])
  }
  if (input && typeof input === 'object') return Object.entries(input)
  return []
}

function normalizeSites(input) {
  const seen = new Set()
  const list = []
  for (const [key, raw] of rawEntries(input)) {
    let id
    let label
    if (typeof raw === 'string') {
      id = typeof key === 'string' ? key : raw
      label = raw
    } else if (raw && typeof raw === 'object') {
      id = raw.id ?? key
      label = typeof raw.label === 'string' ? raw.label : (typeof raw.name === 'string' ? raw.name : id)
    } else {
      fail(500, 'invalid-access-config')
    }
    if (typeof id !== 'string' || id === '' || typeof label !== 'string') {
      fail(500, 'invalid-access-config')
    }
    if (seen.has(id)) continue
    seen.add(id)
    list.push({ id, label })
  }
  return list
}

function normalizeMembers(input) {
  const members = new Map()
  for (const [key, raw] of rawEntries(input)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(500, 'invalid-access-config')
    const id = raw.id ?? key
    if (typeof id !== 'string' || id === '' || members.has(id)) fail(500, 'invalid-access-config')
    if (raw.role !== 'admin' && raw.role !== 'viewer') fail(500, 'invalid-access-config')
    if (!Array.isArray(raw.sites)) fail(500, 'invalid-access-config')
    const configuredSites = []
    const seen = new Set()
    for (const site of raw.sites) {
      if (typeof site !== 'string' || site === '') fail(500, 'invalid-access-config')
      if (seen.has(site)) continue
      seen.add(site)
      configuredSites.push(site)
    }
    if (typeof raw.issuer !== 'string' || raw.issuer === '' ||
        typeof raw.subject !== 'string' || raw.subject === '') {
      fail(500, 'invalid-access-config')
    }
    members.set(id, {
      id,
      label: typeof raw.label === 'string' && raw.label !== '' ? raw.label : id,
      email: typeof raw.email === 'string' ? raw.email : null,
      team: typeof raw.team === 'string' ? raw.team : null,
      role: raw.role,
      sites: configuredSites,
      issuer: raw.issuer,
      subject: raw.subject,
    })
  }
  return members
}

function parseMemberInput(input) {
  if (typeof input === 'string') return { id: input, auth: null, malformed: false }
  if (!input || typeof input !== 'object') return { id: null, auth: null, malformed: true }
  const id = typeof input.id === 'string' && input.id !== '' ? input.id : null
  const hasIssuer = input.issuer !== undefined && input.issuer !== null
  const hasSubject = input.subject !== undefined && input.subject !== null
  if (!hasIssuer && !hasSubject) return { id, auth: null, malformed: id === null }
  if (typeof input.issuer === 'string' && input.issuer !== '' &&
      typeof input.subject === 'string' && input.subject !== '') {
    return { id, auth: { issuer: input.issuer, subject: input.subject }, malformed: id === null }
  }
  return { id, auth: null, malformed: true }
}

function normalizeActive(row) {
  if (!isPlainObject(row)) return null
  if (typeof row.id !== 'string' || row.id === '') return null
  if (typeof row.site !== 'string' || row.site === '') return null
  if (!Number.isSafeInteger(row.generation) || row.generation < 1) return null
  if (typeof row.binding !== 'string' || row.binding === '') return null
  if (typeof row.fingerprint !== 'string' || row.fingerprint === '') return null
  return {
    id: row.id,
    site: row.site,
    generation: row.generation,
    binding: row.binding,
    fingerprint: row.fingerprint,
  }
}

function matchesConfig(active, config, siteIds) {
  return config !== null && typeof config === 'object' &&
    config.id === active.id &&
    typeof config.name === 'string' &&
    config.site === active.site && siteIds.has(active.site) &&
    config.generation === active.generation &&
    typeof config.fingerprint === 'string' && config.fingerprint !== '' &&
    config.fingerprint === active.fingerprint
}

function parseJsonArray(text) {
  try {
    const value = JSON.parse(text)
    return Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

function parseStoredProfile(row) {
  const version = Number.isSafeInteger(row.version) && row.version >= 0 ? row.version : 0
  const pending = row.pending_revocation === 1 || row.pending_revocation === true
  const until = row.until === null ? null : (Number.isSafeInteger(row.until) && row.until >= 0 ? row.until : null)
  const profile = {
    valid: true,
    role: assignableRoles.includes(row.role) ? row.role : null,
    sites: [],
    devices: [],
    grants: [],
    until,
    version,
    issuer: typeof row.issuer === 'string' ? row.issuer : '',
    subject: typeof row.subject === 'string' ? row.subject : '',
    pending,
  }
  if (!profile.role || !Number.isSafeInteger(row.version) || row.version < 1 ||
      row.until !== null && until === null || !profile.issuer || !profile.subject) {
    profile.valid = false
  }

  const sites = parseJsonArray(row.sites_json)
  const grants = parseJsonArray(row.grants_json)
  const deviceRows = parseJsonArray(row.devices_json)
  if (!sites || !grants || !deviceRows) {
    profile.valid = false
  } else {
    const seenSites = new Set()
    for (const site of sites) {
      if (typeof site !== 'string' || site === '' || seenSites.has(site)) {
        profile.valid = false
        break
      }
      seenSites.add(site)
      profile.sites.push(site)
    }
    const seenGrants = new Set()
    for (const grant of grants) {
      if (typeof grant !== 'string' || !delegateGrants.includes(grant) || seenGrants.has(grant)) {
        profile.valid = false
        break
      }
      seenGrants.add(grant)
      profile.grants.push(grant)
    }
    const seenDevices = new Set()
    for (const item of deviceRows) {
      if (!isPlainObject(item) ||
          typeof item.id !== 'string' || item.id === '' || seenDevices.has(item.id) ||
          typeof item.site !== 'string' || item.site === '' ||
          !Number.isSafeInteger(item.generation) || item.generation < 1 ||
          typeof item.binding !== 'string' || item.binding === '' ||
          typeof item.fingerprint !== 'string' || item.fingerprint === '') {
        profile.valid = false
        break
      }
      seenDevices.add(item.id)
      profile.devices.push({
        id: item.id,
        site: item.site,
        generation: item.generation,
        binding: item.binding,
        fingerprint: item.fingerprint,
      })
    }
  }
  if (profile.valid && profile.role !== 'employee' && profile.devices.length > 0) profile.valid = false
  if (profile.valid && profile.role === 'disabled' &&
      (profile.sites.length > 0 || profile.devices.length > 0 || profile.grants.length > 0)) {
    profile.valid = false
  }
  if (profile.valid && profile.role === 'delegate' && profile.until === null) profile.valid = false
  if (profile.valid && profile.role !== 'delegate' && profile.grants.length > 0) profile.valid = false
  return profile
}

function pinMatches(pin, active) {
  const entry = active.get(pin.id)
  if (!entry) return false
  const current = entry.active
  return current.id === pin.id && current.site === pin.site &&
    current.generation === pin.generation &&
    current.binding === pin.binding && current.fingerprint === pin.fingerprint
}

function matchedDeviceIds(profile, active, allowedSites) {
  const allowed = new Set(allowedSites)
  const known = !!active && typeof active.get === 'function'
  const ids = []
  for (const pin of profile.devices) {
    if (!allowed.has(pin.site)) continue
    if (!known || pinMatches(pin, active)) ids.push(pin.id)
  }
  return ids
}

function normalizeLostRights(input) {
  const pick = list => Array.isArray(list)
    ? [...new Set(list.filter(value => typeof value === 'string' && value !== ''))].sort()
    : []
  const value = input && typeof input === 'object' ? input : {}
  const explicit = Object.hasOwn(value, 'readSites') && Object.hasOwn(value, 'supportSites')
  let readSites
  let supportSites
  if (explicit) {
    readSites = pick(value.readSites)
    supportSites = pick(value.supportSites)
  } else {
    const legacySites = pick(value.sites)
    supportSites = pick(value.supportSites)
    const supportSet = new Set(supportSites)
    readSites = legacySites.filter(site => !supportSet.has(site))
  }
  const sites = [...new Set([...readSites, ...supportSites])].sort()
  return {
    sites,
    grants: pick(value.grants),
    devices: pick(value.devices),
    readSites,
    supportSites,
  }
}

function hasLostRights(lost) {
  return lost.sites.length > 0 || lost.grants.length > 0 || lost.devices.length > 0 ||
    (Array.isArray(lost.supportSites) && lost.supportSites.length > 0)
}

function effectiveReadSites(access) {
  if (!access || !Array.isArray(access.sites)) return []
  if (access.role === 'viewer') return [...access.sites]
  if (access.role === 'delegate' && Array.isArray(access.grants) && access.grants.includes('reports')) {
    return [...access.sites]
  }
  return []
}

function effectiveSupportSites(access) {
  if (!access || !Array.isArray(access.sites)) return []
  if (access.role === 'delegate' && Array.isArray(access.grants) && access.grants.includes('support')) {
    return [...access.sites]
  }
  return []
}

function lostRightsBetween(previous, next) {
  const nextRead = new Set(effectiveReadSites(next))
  const nextSupport = new Set(effectiveSupportSites(next))
  const nextGrants = new Set(next.grants)
  const nextDevices = new Set(next.devices)
  const readSites = effectiveReadSites(previous).filter(site => !nextRead.has(site))
  const supportSites = effectiveSupportSites(previous).filter(site => !nextSupport.has(site))
  return normalizeLostRights({
    readSites,
    supportSites,
    grants: previous.grants.filter(grant => !nextGrants.has(grant)),
    devices: previous.devices.filter(device => !nextDevices.has(device)),
  })
}

function parseLostRightsRecord(text) {
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { lost: normalizeLostRights({}), explicit: false }
    }
    const explicit = Object.hasOwn(value, 'readSites') && Object.hasOwn(value, 'supportSites')
    return { lost: normalizeLostRights(value), explicit }
  } catch {
    return { lost: normalizeLostRights({}), explicit: false }
  }
}

function parseLostRights(text) {
  return parseLostRightsRecord(text).lost
}

function parseRevocationLost(text) {
  if (typeof text !== 'string' || text === '') return null
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!isPlainObject(value)) return null
  if (!Array.isArray(value.grants) || !Array.isArray(value.devices)) return null
  const explicit = Object.hasOwn(value, 'readSites') && Object.hasOwn(value, 'supportSites')
  if (explicit) {
    if (!Array.isArray(value.readSites) || !Array.isArray(value.supportSites)) return null
  } else if (!Array.isArray(value.sites)) {
    return null
  }
  for (const field of ['sites', 'readSites', 'supportSites', 'grants', 'devices']) {
    if (!Object.hasOwn(value, field)) continue
    if (stringListOf(value[field]) === null) return null
  }
  return normalizeLostRights(value)
}

function legacyClassificationMatchesLost(lost, classification) {
  const lostSites = new Set(lost.sites)
  for (const list of [classification.readSites, classification.supportSites, classification.removedSites]) {
    for (const site of list) {
      if (!lostSites.has(site)) return false
    }
  }
  return true
}

function revocationEventCounts(row) {
  const lost = parseRevocationLost(row.lost_json)
  if (!lost) return null
  const hasClassification = row.legacy_classification !== null &&
    row.legacy_classification !== undefined
  if (hasClassification) {
    if (row.cause !== 'assignment-change') return null
    const classification = parseLegacyClassification(row.legacy_classification)
    if (!classification) return null
    if (!legacyClassificationMatchesLost(lost, classification)) return null
    const actualSites = new Set([
      ...classification.readSites,
      ...classification.supportSites,
    ])
    if (actualSites.size === 0 && lost.grants.length === 0 && lost.devices.length === 0) {
      return null
    }
    return {
      siteCount: actualSites.size,
      deviceCount: lost.devices.length,
      grantCount: lost.grants.length,
    }
  }
  if (!hasLostRights(lost)) return null
  return {
    siteCount: lost.sites.length,
    deviceCount: lost.devices.length,
    grantCount: lost.grants.length,
  }
}

function parseLegacyClassification(text) {
  if (typeof text !== 'string' || text === '') return null
  try {
    const value = JSON.parse(text)
    if (!isPlainObject(value)) return null
    const readSites = stringListOf(value.readSites)
    const supportSites = stringListOf(value.supportSites)
    const removedSites = stringListOf(value.removedSites)
    if (!readSites || !supportSites || !removedSites) return null
    return { readSites, supportSites, removedSites }
  } catch {
    return null
  }
}

function stringListOf(value) {
  if (!Array.isArray(value)) return null
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string' || item === '') return null
    seen.add(item)
  }
  return [...seen].sort()
}

function parseLegacyCanonicalExpiry(text) {
  if (typeof text !== 'string' || text === '') return null
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!isPlainObject(value)) return null
  const keys = Reflect.ownKeys(value)
  if (keys.length !== 3 || !Object.hasOwn(value, 'sites') ||
      !Object.hasOwn(value, 'grants') || !Object.hasOwn(value, 'devices')) return null
  const sites = stringListOf(value.sites)
  const grants = stringListOf(value.grants)
  const devices = stringListOf(value.devices)
  if (!sites || !grants || !devices) return null
  if (text !== JSON.stringify({ sites, grants, devices })) return null
  return { sites, grants, devices }
}

function parseLegacyCanonicalLoss(text) {
  const legacy = parseLegacyCanonicalExpiry(text)
  if (!legacy) return null
  return normalizeLostRights(legacy)
}

function parseExplicitHistoricalLoss(text) {
  if (typeof text !== 'string' || text === '') return null
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!isPlainObject(value)) return null
  if (Reflect.ownKeys(value).length !== 5) return null
  for (const field of ['sites', 'readSites', 'supportSites', 'grants', 'devices']) {
    if (!Object.hasOwn(value, field)) return null
    if (!stringListOf(value[field])) return null
  }
  return normalizeLostRights(value)
}

function sameArrayValues(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function sameLostRights(left, right) {
  return sameArrayValues(left.sites, right.sites) &&
    sameArrayValues(left.grants, right.grants) &&
    sameArrayValues(left.devices, right.devices) &&
    sameArrayValues(left.readSites, right.readSites) &&
    sameArrayValues(left.supportSites, right.supportSites)
}

function stringSet(values) {
  if (!Array.isArray(values)) return null
  const set = new Set()
  for (const value of values) {
    if (typeof value !== 'string' || value === '' || set.has(value)) return null
    set.add(value)
  }
  return set
}

function sameSetValues(values, set) {
  if (!Array.isArray(values) || values.length !== set.size) return false
  for (const value of values) {
    if (typeof value !== 'string' || !set.has(value)) return false
  }
  return true
}

function emptyAuditList(value) {
  return value === undefined || (Array.isArray(value) && value.length === 0)
}

function profileMatchesAuditAfter(profile, afterRole, afterGrants) {
  if (!profile || profile.role !== afterRole) return false
  const profileGrants = stringSet(profile.grants)
  if (!profileGrants || profileGrants.size !== afterGrants.size) return false
  for (const grant of afterGrants) {
    if (!profileGrants.has(grant)) return false
  }
  return true
}

function auditProvesLegacySiteOverrecord(
  audits, memberId, version, lossAt, lost, memberMap, profile,
) {
  if (!Array.isArray(audits) || audits.length === 0) return null
  if (!lost || !Array.isArray(lost.sites) || !Array.isArray(lost.grants) ||
      !Array.isArray(lost.devices)) return null
  if (lost.supportSites && lost.supportSites.length > 0) return null
  if (lost.grants.length > 0 || lost.devices.length > 0 || lost.sites.length === 0) return null
  const matching = audits.filter(audit => audit.at === lossAt)
  if (matching.length !== 1) return null
  const audit = matching[0]
  if (typeof audit.actor_id !== 'string' || audit.actor_id === '' ||
      typeof audit.actor_issuer !== 'string' || audit.actor_issuer === '' ||
      typeof audit.actor_subject !== 'string' || audit.actor_subject === '') {
    return null
  }
  if (audit.target_id !== memberId || audit.version !== version) return null
  const actor = memberMap.get(audit.actor_id)
  if (!actor || actor.role !== 'admin' || audit.actor_id === memberId ||
      actor.issuer !== audit.actor_issuer || actor.subject !== audit.actor_subject) {
    return null
  }
  const target = memberMap.get(memberId)
  if (!target || target.role !== 'viewer') return null
  let detail
  try {
    detail = JSON.parse(audit.detail)
  } catch {
    return null
  }
  if (!isPlainObject(detail)) return null
  const { before, after } = detail
  if (!isPlainObject(before) || !isPlainObject(after)) return null
  if (before.version !== version - 1 || after.version !== version) return null
  if (before.role !== 'viewer' || after.role !== 'delegate') return null
  if (!emptyAuditList(before.grants) || !emptyAuditList(before.devices) ||
      !emptyAuditList(after.devices)) return null
  const grants = stringSet(after.grants)
  if (!grants || grants.size === 0 ||
      (!grants.has('reports') && !grants.has('support'))) return null
  for (const grant of grants) {
    if (!delegateGrants.includes(grant)) return null
  }
  if (!profileMatchesAuditAfter(profile, after.role, grants)) return null
  const beforeSites = stringSet(before.sites)
  const afterSites = stringSet(after.sites)
  if (!beforeSites || !afterSites) return null
  if (!sameSetValues(lost.sites, beforeSites)) return null
  const afterReadSites = grants.has('reports') ? afterSites : new Set()
  return {
    lostSites: before.sites.filter(site => !afterSites.has(site)).sort(),
    readSites: before.sites.filter(site => !afterReadSites.has(site)).sort(),
    supportSites: [],
  }
}

function auditRoleTransitionRetainedSites(audits, memberId, version, lossAt, profile, memberMap) {
  if (!Array.isArray(audits) || audits.length === 0) return null
  const matching = audits.filter(audit => audit.at === lossAt)
  if (matching.length !== 1) return null
  const audit = matching[0]
  if (typeof audit.actor_id !== 'string' || audit.actor_id === '' ||
      typeof audit.actor_issuer !== 'string' || audit.actor_issuer === '' ||
      typeof audit.actor_subject !== 'string' || audit.actor_subject === '') {
    return null
  }
  if (audit.target_id !== memberId || audit.version !== version) return null
  const actor = memberMap.get(audit.actor_id)
  if (!actor || actor.role !== 'admin' || audit.actor_id === memberId ||
      actor.issuer !== audit.actor_issuer || actor.subject !== audit.actor_subject) {
    return null
  }
  const target = memberMap.get(memberId)
  if (!target || target.role !== 'viewer') return null
  let detail
  try {
    detail = JSON.parse(audit.detail)
  } catch {
    return null
  }
  if (!isPlainObject(detail)) return null
  const { before, after } = detail
  if (!isPlainObject(before) || !isPlainObject(after)) return null
  if (before.version !== version - 1 || after.version !== version) return null
  if (!assignableRoles.includes(before.role) || !assignableRoles.includes(after.role)) return null
  if (before.role === after.role) return null
  const afterGrants = stringSet(after.grants === undefined ? [] : after.grants)
  if (!afterGrants) return null
  for (const grant of afterGrants) {
    if (!delegateGrants.includes(grant)) return null
  }
  if (after.role !== 'delegate' && afterGrants.size > 0) return null
  if (!profileMatchesAuditAfter(profile, after.role, afterGrants)) return null
  const afterSites = stringSet(after.sites)
  if (!afterSites) return null
  return afterSites
}
