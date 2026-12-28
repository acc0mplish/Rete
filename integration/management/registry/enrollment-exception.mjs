import { randomBytes } from 'node:crypto'
import { prepareAccessAudit } from './access-audit.mjs'
import { actorHash } from './receipts.mjs'
import { fail, isDeviceId } from './validation.mjs'

const reasons = new Set(['identity', 'approval', 'network', 'installation', 'other'])
const retries = new Set(['blocked', 'ready', 'scheduled'])
const token = () => randomBytes(32).toString('hex')
const isToken = value => typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value)

function validValues(reason, retry) {
  return (reason === null && retry === null) || (reasons.has(reason) && retries.has(retry))
}

function validOwner(id, hash) {
  return isDeviceId(id) && isToken(hash)
}

function validTimestamp(value) {
  if (typeof value !== 'string' || value.length !== 24) return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}

function validateCommand(body) {
  if (!body || typeof body !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(body)) ||
      Reflect.ownKeys(body).length !== 3 ||
      !['revision', 'reason', 'retry'].every(key => Object.hasOwn(body, key)) ||
      !isToken(body.revision) || !validValues(body.reason, body.retry)) {
    fail(400, 'invalid-enrollment-exception')
  }
}

function validateState(saved) {
  const { binding, revision, reason, retry, owner_id: ownerId, owner_hash: ownerHash,
    changed_at: changedAt } = saved
  const ownerMatchesState = reason === null
    ? ownerId === null && ownerHash === null && changedAt === null
    : validOwner(ownerId, ownerHash) && validTimestamp(changedAt)
  if (!isToken(binding) || !isToken(revision) || !validValues(reason, retry) || !ownerMatchesState) {
    fail(503, 'unavailable')
  }
}

function validateHistory(rows, saved, findActor) {
  function validHistoryOwner(id, hash) {
    if (!validOwner(id, hash)) return false
    const current = findActor.get(hash)
    return !current || current.id === id
  }

  for (const [index, row] of rows.entries()) {
    const previous = rows[index + 1]
    const previousIsActive = previous?.action === 'save'
    const previousOwnerMatches = previous || row.first_change
      ? row.previous_owner_id === (previousIsActive ? previous.owner_id : null) &&
        row.previous_owner_hash === (previousIsActive ? previous.owner_hash : null)
      : true
    const sameOwner = row.owner_id === row.previous_owner_id &&
      row.owner_hash === row.previous_owner_hash
    const emptyPrevious = row.previous_owner_id === null && row.previous_owner_hash === null
    if (!validHistoryOwner(row.owner_id, row.owner_hash) ||
        (!emptyPrevious && !validHistoryOwner(row.previous_owner_id, row.previous_owner_hash)) ||
        (row.owner_hash === row.previous_owner_hash && !sameOwner) ||
        !previousOwnerMatches || !reasons.has(row.reason) || !retries.has(row.retry) ||
        !validTimestamp(row.recorded_at)) {
      fail(503, 'unavailable')
    }
    switch (row.action) {
      case 'save':
        if (row.actor !== row.owner_hash) fail(503, 'unavailable')
        break
      case 'clear':
      case 'invalidate':
        if (!sameOwner || (row.action === 'clear' ? !isToken(row.actor) : row.actor !== 'system') ||
            (previous && (!previousIsActive || row.reason !== previous.reason ||
              row.retry !== previous.retry))) {
          fail(503, 'unavailable')
        }
        break
      default:
        fail(503, 'unavailable')
    }
  }

  const latest = rows[0]
  if (latest?.action === 'save'
    ? saved.reason !== latest.reason || saved.retry !== latest.retry ||
      saved.owner_id !== latest.owner_id || saved.owner_hash !== latest.owner_hash ||
      saved.changed_at !== latest.recorded_at
    : saved.reason !== null) {
    fail(503, 'unavailable')
  }
}

function checkedWriter(db) {
  const totalChanges = db.prepare('SELECT total_changes() AS count')
  return (statement, expected, ...values) => {
    const before = totalChanges.get().count
    const { changes } = statement.run(...values)
    if (changes !== expected || totalChanges.get().count - before !== expected) {
      fail(503, 'unavailable')
    }
  }
}

function auditWriter(db) {
  const audit = prepareAccessAudit(db, 'enrollment_exception_audit')
  return (saved, action, actor, now, previous = saved) => {
    if (!audit.write(saved.id, actor, action, now, saved.binding, saved.reason,
      saved.retry, saved.owner_id, saved.owner_hash, previous.owner_id, previous.owner_hash)) {
      fail(503, 'unavailable')
    }
  }
}

function stateWriter(db) {
  const update = db.prepare(`
    UPDATE enrollment_exception
    SET revision = ?, reason = ?, retry = ?, owner_id = ?, owner_hash = ?, changed_at = ?
    WHERE id = ? AND binding = ? AND revision = ?
  `)
  const find = db.prepare('SELECT * FROM enrollment_exception WHERE id = ?')
  const writeChecked = checkedWriter(db)
  return (saved, reason, retry, ownerId, ownerHash, changedAt) => {
    const revision = token()
    const expected = { ...saved, revision, reason, retry, owner_id: ownerId, owner_hash: ownerHash,
      changed_at: changedAt }
    writeChecked(update, 1, revision, reason, retry, ownerId, ownerHash, changedAt,
      saved.id, saved.binding, saved.revision)
    const actual = find.get(saved.id)
    if (!actual || Object.keys(expected).some(key => actual[key] !== expected[key])) {
      fail(503, 'unavailable')
    }
    return expected
  }
}

export function reconcileEnrollmentExceptions(db, organizationId, plannedAssets, candidates, members) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS enrollment_exception_admin (
      id TEXT PRIMARY KEY,
      actor_hash TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS enrollment_exception (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      name TEXT NOT NULL,
      spki_sha256 TEXT,
      binding TEXT NOT NULL,
      revision TEXT NOT NULL,
      reason TEXT,
      retry TEXT,
      owner_id TEXT,
      owner_hash TEXT,
      changed_at TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS enrollment_exception_audit (
      ordinal INTEGER PRIMARY KEY,
      id TEXT NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('read', 'save', 'clear', 'invalidate')),
      recorded_at TEXT NOT NULL,
      binding TEXT NOT NULL,
      reason TEXT,
      retry TEXT,
      owner_id TEXT,
      owner_hash TEXT,
      previous_owner_id TEXT,
      previous_owner_hash TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS enrollment_exception_history_by_binding
      ON enrollment_exception_audit (id, binding, ordinal DESC) WHERE action <> 'read';
    CREATE TABLE IF NOT EXISTS enrollment_exception_queue_audit (
      actor TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      filter TEXT NOT NULL CHECK (filter IN ('all', 'none', 'blocked', 'ready', 'scheduled', 'mine')),
      matched_count INTEGER NOT NULL CHECK (matched_count >= 0),
      returned_count INTEGER NOT NULL CHECK (returned_count BETWEEN 0 AND matched_count)
    ) STRICT;
  `)
  const admins = new Map([...members.values()].filter(member => member.role === 'admin')
    .map(member => [member.id, actorHash(member)]))
  const { count } = db.prepare('SELECT count(*) AS count FROM enrollment_exception_admin').get()
  const writeChecked = checkedWriter(db)
  writeChecked(db.prepare('DELETE FROM enrollment_exception_admin'), count)
  const insertAdmin = db.prepare('INSERT INTO enrollment_exception_admin VALUES (?, ?)')
  for (const [id, hash] of admins) writeChecked(insertAdmin, 1, id, hash)

  const fingerprints = new Map(candidates.map(({ id, spkiSha256 }) => [id, spkiSha256]))
  const assets = new Map(plannedAssets.map(asset => [
    asset.id, { ...asset, fingerprint: fingerprints.get(asset.id) ?? null },
  ]))
  const bindings = new Map()
  const audit = auditWriter(db)
  const write = stateWriter(db)
  const remove = db.prepare('DELETE FROM enrollment_exception WHERE id = ?')
  const now = new Date().toISOString()
  for (const saved of db.prepare('SELECT * FROM enrollment_exception').all()) {
    const asset = assets.get(saved.id)
    if (asset && saved.organization_id === organizationId && asset.site === saved.site_id &&
        asset.name === saved.name && asset.fingerprint === saved.spki_sha256) {
      validateState(saved)
      if (saved.owner_id !== null && admins.get(saved.owner_id) !== saved.owner_hash) {
        audit(saved, 'invalidate', 'system', now)
        write(saved, null, null, null, null, null)
      }
      bindings.set(saved.id, { ...asset, binding: saved.binding })
    } else {
      if (saved.reason !== null) audit(saved, 'invalidate', 'system', now)
      writeChecked(remove, 1, saved.id)
    }
  }
  const insert = db.prepare(`
    INSERT INTO enrollment_exception (id, organization_id, site_id, name, spki_sha256, binding, revision)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  for (const [id, asset] of assets) {
    if (bindings.has(id)) continue
    const binding = token()
    writeChecked(insert, 1, id, organizationId, asset.site, asset.name, asset.fingerprint, binding, token())
    bindings.set(id, { ...asset, binding })
  }
  return bindings
}

export function createEnrollmentException(db, organizationId, bindings) {
  const find = db.prepare('SELECT * FROM enrollment_exception WHERE id = ?')
  const findAdmin = db.prepare('SELECT actor_hash FROM enrollment_exception_admin WHERE id = ?')
  const findActor = db.prepare('SELECT id FROM enrollment_exception_admin WHERE actor_hash = ?')
  const findHistory = db.prepare(`
    SELECT actor, action, recorded_at, reason, retry, owner_id, owner_hash,
      previous_owner_id, previous_owner_hash,
      ordinal = (
        SELECT ordinal FROM enrollment_exception_audit
        WHERE id = ?1 AND binding = ?2 AND action <> 'read'
        ORDER BY ordinal LIMIT 1
      ) AS first_change
    FROM enrollment_exception_audit
    WHERE id = ?1 AND binding = ?2 AND action <> 'read'
    ORDER BY ordinal DESC LIMIT 21
  `)
  const findInstallation = db.prepare('SELECT 1 FROM installation WHERE id = ?')
  const findMany = db.prepare(`
    SELECT target.value AS requested_id, exception.*, installation.id IS NOT NULL AS registered,
      owner.actor_hash AS current_owner_hash
    FROM json_each(?) AS target
    LEFT JOIN enrollment_exception AS exception ON exception.id = target.value
    LEFT JOIN installation ON installation.id = target.value
    LEFT JOIN enrollment_exception_admin AS owner ON owner.id = exception.owner_id
  `)
  const queueAudit = prepareAccessAudit(db, 'enrollment_exception_queue_audit')
  const audit = auditWriter(db)
  const write = stateWriter(db)
  const isCurrentAdmin = (id, hash) => findAdmin.get(id)?.actor_hash === hash

  function requireAdmin({ configured, admin }) {
    if (!admin) fail(403, 'forbidden')
    const actor = actorHash(configured)
    if (!isCurrentAdmin(configured.id, actor)) fail(403, 'forbidden')
    return actor
  }

  function validateAsset(saved, asset) {
    validateState(saved)
    if (saved.binding !== asset.binding) fail(409, 'stale-enrollment-exception')
    if (saved.organization_id !== organizationId || saved.site_id !== asset.site ||
        saved.name !== asset.name || saved.spki_sha256 !== asset.fingerprint) {
      fail(503, 'unavailable')
    }
  }

  function supported({ configured, admin, allowed }) {
    if (!admin || !isCurrentAdmin(configured.id, actorHash(configured))) return false
    for (const [id, asset] of bindings) {
      if (allowed.has(asset.site) && find.get(id)?.binding === asset.binding) return true
    }
    return false
  }

  function history(saved, scopeRevision) {
    const rows = findHistory.all(saved.id, saved.binding)
    const hasMore = rows.length === 21
    validateHistory(rows, saved, findActor)
    const events = rows.slice(0, 20).map(row => ({
      action: row.action === 'save' && row.previous_owner_hash !== null &&
        row.previous_owner_hash !== row.actor ? 'takeover' : row.action,
      recordedAt: row.recorded_at,
      reason: row.reason,
      retry: row.retry,
      actorId: row.action === 'save'
        ? (isCurrentAdmin(row.owner_id, row.actor) ? row.owner_id : null)
        : (row.action === 'clear' ? findActor.get(row.actor)?.id ?? null : null),
      previousOwnerId: isCurrentAdmin(row.previous_owner_id, row.previous_owner_hash)
        ? row.previous_owner_id : null,
    }))
    return { scopeRevision, id: saved.id, siteId: saved.site_id, revision: saved.revision, hasMore, events }
  }

  function access(scope, id, body, readHistory = false) {
    const { configured, allowed, revision } = scope
    const actor = requireAdmin(scope)
    const asset = bindings.get(id)
    if (!asset || !allowed.has(asset.site) || findInstallation.get(id)) fail(404, 'not-found')
    let saved = find.get(id)
    if (!saved) fail(404, 'not-found')
    validateAsset(saved, asset)
    if (saved.owner_id !== null && !isCurrentAdmin(saved.owner_id, saved.owner_hash)) {
      fail(503, 'unavailable')
    }

    const now = new Date().toISOString()
    if (body === undefined) {
      audit(saved, 'read', actor, now)
      if (readHistory) return history(saved, revision)
    } else {
      validateCommand(body)
      const clearing = body.reason === null
      if (body.revision !== saved.revision || (clearing && saved.reason === null)) {
        fail(409, 'stale-enrollment-exception')
      }
      const previous = saved
      saved = clearing
        ? write(saved, null, null, null, null, null)
        : write(saved, body.reason, body.retry, configured.id, actor, now)
      audit(clearing ? previous : saved, clearing ? 'clear' : 'save', actor, now, previous)
    }
    return {
      scopeRevision: revision,
      id: saved.id,
      siteId: saved.site_id,
      revision: saved.revision,
      reason: saved.reason,
      retry: saved.retry,
      ownerId: saved.owner_id,
      changedAt: saved.changed_at,
    }
  }

  function readQueue(scope, ids) {
    const actor = requireAdmin(scope)
    const rows = new Map()
    for (const saved of findMany.all(JSON.stringify(ids))) {
      const asset = bindings.get(saved.requested_id)
      if (!asset || !scope.allowed.has(asset.site) || saved.registered || saved.id === null) {
        fail(404, 'not-found')
      }
      validateAsset(saved, asset)
      if (saved.owner_id !== null && saved.current_owner_hash !== saved.owner_hash) {
        fail(503, 'unavailable')
      }
      const exception = saved.reason === null ? null : {
        reason: saved.reason,
        retry: saved.retry,
        ownerId: saved.owner_id,
        mine: saved.owner_id === scope.configured.id && saved.owner_hash === actor,
      }
      rows.set(saved.id, {
        exception,
        snapshot: [saved.id, saved.binding, saved.revision, exception, saved.owner_hash, saved.changed_at],
      })
    }
    return { actor, rows }
  }

  function auditQueue(actor, filter, matchedCount, returnedCount) {
    if (!queueAudit.write(actor, new Date().toISOString(), filter, matchedCount, returnedCount)) {
      fail(503, 'unavailable')
    }
  }

  return { access, history: (scope, id) => access(scope, id, undefined, true), supported, readQueue, auditQueue }
}
