import { fail } from './validation.mjs'

const assignableRoles = ['viewer', 'delegate', 'employee', 'disabled']
const delegateGrants = ['reports', 'audit', 'support']
const setFields = ['id', 'version', 'role', 'sites', 'devices', 'until', 'grants']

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
    CREATE TABLE IF NOT EXISTS access_ledger_authority_loss (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      organization_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      cause TEXT NOT NULL,
      lost_json TEXT NOT NULL,
      at INTEGER NOT NULL,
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
      PRIMARY KEY (organization_id, receipt_id)
    )
  `)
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

  const latestLossAtForVersion = (memberId, version) => {
    const row = db.prepare(`
      SELECT MAX(at) AS at
      FROM access_ledger_authority_loss
      WHERE organization_id = ? AND member_id = ? AND version = ?
    `).get(organizationId, memberId, version)
    return row && row.at !== null && row.at !== undefined ? row.at : null
  }

  const latestConfirmedAtForVersion = (memberId, version) => {
    const row = db.prepare(`
      SELECT MAX(confirmed_at) AS at
      FROM access_ledger_revocation_receipts
      WHERE organization_id = ? AND member_id = ? AND version = ?
    `).get(organizationId, memberId, version)
    return row && row.at !== null && row.at !== undefined ? row.at : null
  }

  const hasUnconfirmedLoss = (memberId, version) => {
    const lossAt = latestLossAtForVersion(memberId, version)
    if (lossAt === null) return false
    const confirmedAt = latestConfirmedAtForVersion(memberId, version)
    return confirmedAt === null || lossAt > confirmedAt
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
      db.prepare(`
        UPDATE access_ledger_assignments
        SET pending_revocation = ?
        WHERE organization_id = ? AND member_id = ? AND version = ?
      `).run(pending ? 1 : 0, organizationId, memberId, version)
    }
    return pending
  }

  const recordLoss = (memberId, version, cause, lostInput, at) => {
    if (typeof memberId !== 'string' || memberId === '') return false
    const lost = normalizeLostRights(lostInput)
    if (!hasLostRights(lost)) return false
    const result = db.prepare(`
      INSERT INTO access_ledger_authority_loss
        (organization_id, member_id, version, cause, lost_json, at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(organization_id, member_id, version, cause, lost_json) DO NOTHING
    `).run(organizationId, memberId, version, cause, JSON.stringify(lost), at)
    if (result.changes > 0) reconcilePending(memberId, version)
    return result.changes > 0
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
    db.prepare(`
      INSERT INTO access_ledger_identity_invalidations
        (organization_id, member_id, version, issuer, subject, at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(organization_id, member_id, version, issuer, subject) DO NOTHING
    `).run(organizationId, memberId, version, issuer, subject, at)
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

  const evaluateProfile = (profile, now, active, allowedSites, memberId) => {
    const allowed = new Set(allowedSites)
    const currentSites = profile.sites.filter(id => allowed.has(id))
    const disabled = () => disabledDto(profile.version, profile.until, profile.pending)

    const removedSites = profile.sites.filter(id => !allowed.has(id))
    const removedPins = profile.role === 'employee'
      ? profile.devices.filter(pin => !allowed.has(pin.site)).map(pin => pin.id)
      : []
    if (removedSites.length > 0 || removedPins.length > 0) {
      recordLoss(memberId, profile.version, 'assignment-change', {
        sites: removedSites,
        grants: [],
        devices: removedPins,
      }, now)
      profile.pending = reconcilePending(memberId, profile.version)
    }

    if (profile.until !== null && now >= profile.until) {
      recordLoss(memberId, profile.version, 'expiry', {
        sites: currentSites,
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
      for (const pin of profile.devices) {
        if (!siteSet.has(pin.site)) {
          if (allowed.has(pin.site)) {
            recordLoss(memberId, profile.version, 'binding-change', {
              sites: [],
              grants: [],
              devices: [pin.id],
            }, now)
            profile.pending = reconcilePending(memberId, profile.version)
          }
          continue
        }
        if (pinMatches(pin, active)) {
          assigned.push(pin.id)
        } else {
          recordLoss(memberId, profile.version, 'binding-change', {
            sites: [],
            grants: [],
            devices: [pin.id],
          }, now)
          profile.pending = reconcilePending(memberId, profile.version)
        }
      }
      return dto('employee', currentSites, assigned, [], profile.version, profile.until, profile.pending)
    }
    return disabled()
  }

  const recordIdentityLoss = (profile, now, memberId) => {
    const sites = [...profile.sites]
    recordLoss(memberId, profile.version, 'identity-change', {
      sites,
      grants: profile.role === 'delegate' ? profile.grants : [],
      devices: profile.role === 'employee'
        ? matchedDeviceIds(profile, snapshot(), sites)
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
      let pending
      if (configuredMismatch) {
        pending = withTransaction(() => {
          markIdentityInvalidation(configured.id, profile.version, profile.issuer, profile.subject, now)
          recordIdentityLoss(profile, now, configured.id)
          return reconcilePending(configured.id, profile.version)
        })
      } else {
        pending = reconcilePending(configured.id, profile.version)
      }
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
    const result = evaluateProfile(profile, now, active, allowedSites, configured.id)
    return { dto: result, configured, identity, profile }
  }

  const buildList = now => {
    const memberList = []
    for (const configured of memberMap.values()) {
      const state = resolveInternal({ id: configured.id, issuer: configured.issuer, subject: configured.subject }, now)
      const result = state.dto
      memberList.push({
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
      })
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
    return {
      members: memberList,
      sites: siteList.map(site => ({ id: site.id, label: site.label })),
      devices: deviceList,
    }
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
      db.prepare(`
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
      db.prepare(`
        INSERT INTO access_ledger_audit
          (organization_id, actor_id, actor_issuer, actor_subject, action,
           target_id, version, detail, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        organizationId, actor.id, actor.issuer, actor.subject, 'access.set',
        target.id, nextVersion, detail, now,
      )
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
    return rows.map(row => ({
      memberId: row.member_id,
      version: row.version,
      cause: row.cause,
      lostRights: parseLostRights(row.lost_json),
      at: row.at,
    }))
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
      SELECT member_id, version, confirmed_at
      FROM access_ledger_revocation_receipts
      WHERE organization_id = ? AND receipt_id = ?
    `).get(organizationId, receiptId)
    if (existing) {
      if (existing.member_id === id && existing.version === version &&
          existing.confirmed_at === at && profile.version === version) {
        const lastLoss = latestLossAt(id)
        if (lastLoss !== null && at < lastLoss) fail(409, 'access-receipt-stale')
        return resolveInternal({ id }, currentNow).dto
      }
      fail(409, 'access-receipt-stale')
    }
    if (!profile.valid) fail(409, 'access-revocation-not-pending')
    if (profile.version !== version) fail(409, 'access-version-conflict')
    const lastLoss = latestLossAt(id)
    if (lastLoss !== null && at < lastLoss) fail(409, 'access-receipt-stale')
    const pending = profile.pending || hasUnconfirmedLoss(id, version)
    if (!pending) fail(409, 'access-revocation-not-pending')
    return withTransaction(() => {
      const update = db.prepare(`
        UPDATE access_ledger_assignments
        SET pending_revocation = 0
        WHERE organization_id = ? AND member_id = ? AND version = ?
      `).run(organizationId, id, version)
      if (update.changes !== 1) fail(409, 'access-version-conflict')
      db.prepare(`
        INSERT INTO access_ledger_revocation_receipts
          (organization_id, receipt_id, member_id, version, confirmed_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(organizationId, receiptId, id, version, at)
      return resolveInternal({ id }, currentNow).dto
    })
  }

  return {
    resolve(memberInput, nowInput) {
      return resolveInternal(memberInput, normalizeNow(nowInput)).dto
    },
    execute,
    authorityLossHistory,
    confirmRevocation,
  }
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
  const ids = []
  for (const pin of profile.devices) {
    if (!allowed.has(pin.site)) continue
    if (pinMatches(pin, active)) ids.push(pin.id)
  }
  return ids
}

function normalizeLostRights(input) {
  const pick = list => Array.isArray(list)
    ? [...new Set(list.filter(value => typeof value === 'string' && value !== ''))].sort()
    : []
  const value = input && typeof input === 'object' ? input : {}
  return {
    sites: pick(value.sites),
    grants: pick(value.grants),
    devices: pick(value.devices),
  }
}

function hasLostRights(lost) {
  return lost.sites.length > 0 || lost.grants.length > 0 || lost.devices.length > 0
}

function lostRightsBetween(previous, next) {
  const nextSites = new Set(next.sites)
  const nextGrants = new Set(next.grants)
  const nextDevices = new Set(next.devices)
  const lostSites = previous.sites.filter(site => !nextSites.has(site))
  const narrowsSiteRead =
    (previous.role === 'viewer' && (next.role === 'delegate' || next.role === 'employee')) ||
    (previous.role === 'delegate' && next.role === 'employee')
  if (narrowsSiteRead) {
    for (const site of previous.sites) {
      if (nextSites.has(site) && !lostSites.includes(site)) lostSites.push(site)
    }
  }
  return normalizeLostRights({
    sites: lostSites,
    grants: previous.grants.filter(grant => !nextGrants.has(grant)),
    devices: previous.devices.filter(device => !nextDevices.has(device)),
  })
}

function parseLostRights(text) {
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object') return normalizeLostRights({})
    return normalizeLostRights(value)
  } catch {
    return normalizeLostRights({})
  }
}
