import { createHash, randomUUID } from 'node:crypto'
import { createAssignmentVerifier } from './assignment-verification.mjs'
import { createReceipts, isOperationId } from './receipts.mjs'
import { migrateTags, parseTags } from './tags.mjs'
import { fail, isDeviceId } from './validation.mjs'

const labels = { alias: '별칭', group: '그룹', owner: '담당자', tags: '태그' }
const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const invalid = () => fail(400, 'invalid-assignment')
const isCurrentInstallation = (device, active) =>
  active && active.generation === device.generation && active.fingerprint === device.fingerprint

function object(value) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
}

export function normalizeAssignmentLabel(input) {
  if (input !== null && (typeof input !== 'string' || /[\p{Cc}\p{Cs}]/u.test(input))) invalid()
  const value = input === null ? null : input.trim().normalize('NFC')
  if (value !== null && (!value || [...value].length > 64)) invalid()
  return value
}

function parse(body) {
  if (!object(body) || Reflect.ownKeys(body).length !== 2 ||
      !Object.hasOwn(body, 'targets') || !Object.hasOwn(body, 'changes') ||
      !Array.isArray(body.targets) || body.targets.length < 1 || body.targets.length > 100 ||
      !object(body.changes)) invalid()
  const keys = Reflect.ownKeys(body.changes)
  if (!keys.length || keys.some(key => !Object.hasOwn(labels, key)) ||
      (keys.includes('alias') && body.targets.length !== 1)) invalid()
  const changes = {}
  for (const field of keys) {
    const input = body.changes[field]
    if (field === 'tags') {
      changes.tags = JSON.stringify(parseTags(input, invalid))
      continue
    }
    changes[field] = normalizeAssignmentLabel(input)
  }
  const ids = new Set()
  for (const target of body.targets) {
    if (!object(target) || Reflect.ownKeys(target).length !== 2 ||
        !Object.hasOwn(target, 'id') || !Object.hasOwn(target, 'editVersion') ||
        !isDeviceId(target.id) || ids.has(target.id) ||
        typeof target.editVersion !== 'string' || !/^[0-9a-f]{64}$/.test(target.editVersion)) invalid()
    ids.add(target.id)
  }
  return { targets: body.targets, changes }
}

export function planAssignments(devices, before) {
  return devices.map(({ id, site, generation }) => {
    const previous = before.get(id)
    const unchanged = previous?.active && previous.site === site && previous.generation === generation
    return { id, site, generation, binding: unchanged ? previous.binding : randomUUID(), changes: unchanged ? 0 : 1 }
  })
}

export function reconcileAssignments(db, expected) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS assignment (
      id TEXT PRIMARY KEY,
      site TEXT NOT NULL,
      generation INTEGER NOT NULL,
      binding TEXT NOT NULL UNIQUE,
      version INTEGER NOT NULL DEFAULT 0,
      alias TEXT,
      "group" TEXT,
      owner TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS assignment_history (
      sequence INTEGER PRIMARY KEY,
      binding TEXT NOT NULL,
      id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      actor TEXT NOT NULL,
      received_at TEXT NOT NULL,
      fields TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS assignment_history_binding ON assignment_history(binding, sequence);
  `)
  migrateTags(db)
  const bind = db.prepare(`
    INSERT INTO assignment (id, site, generation, binding) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET site = excluded.site, generation = excluded.generation,
      binding = excluded.binding, version = 0, alias = NULL, "group" = NULL, owner = NULL
    WHERE site <> excluded.site OR generation <> excluded.generation
  `)
  for (const { id, site, generation, binding, changes } of expected) {
    if (bind.run(id, site, generation, binding).changes !== changes) fail(503, 'unavailable')
  }
  db.exec('DELETE FROM assignment WHERE id IN (SELECT id FROM installation WHERE active = 0)')
  checkAssignments(db, expected)
}

export function checkAssignments(db, expected) {
  const read = db.prepare('SELECT site, generation, binding FROM assignment WHERE id = ?')
  for (const { id, site, generation, binding } of expected) {
    const saved = read.get(id)
    if (saved?.site !== site || saved.generation !== generation || saved.binding !== binding) {
      fail(503, 'unavailable')
    }
  }
}

export function createAssignments(db, startup, devices, findActive) {
  const select = `
    SELECT assignment.*, COALESCE(assignment_tags.tags, '[]') AS tags
    FROM assignment LEFT JOIN assignment_tags USING (binding)
  `
  const find = db.prepare(`${select} WHERE assignment.id = ?`)
  const findScoped = db.prepare(`${select} WHERE assignment.id IN (SELECT value FROM json_each(?))`)
  const save = db.prepare('UPDATE assignment SET alias = ?, "group" = ?, owner = ?, version = version + 1 WHERE id = ?')
  const remainingWatchScope = db.prepare('SELECT 1 FROM report_watch_scope WHERE binding = ? LIMIT 1')
  const saveTags = db.prepare(`
    INSERT INTO assignment_tags (binding, tags) VALUES (?, ?)
    ON CONFLICT(binding) DO UPDATE SET tags = excluded.tags
  `)
  const log = db.prepare(`
    INSERT INTO assignment_history (binding, id, generation, actor, received_at, fields)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
  const recent = db.prepare(`
    SELECT actor, received_at, fields FROM assignment_history
    WHERE binding = ? ORDER BY sequence DESC LIMIT 20
  `)
  const version = saved => digest([startup, saved.id, saved.site, saved.generation, saved.binding, saved.version])
  const verify = createAssignmentVerifier(db)
  const receipts = createReceipts(db, ({ allowed }, id, generation) => {
    const device = devices.get(id)
    if (!device || !allowed.has(device.site)) return null
    const active = findActive.get(id)
    if (!isCurrentInstallation(device, active) || active.generation !== generation) return null
    const saved = find.get(id)
    if (saved?.site !== device.site || saved.generation !== generation || !isOperationId(saved.binding)) return null
    return { binding: saved.binding, site: saved.site }
  })

  function project(saved, admin) {
    const device = devices.get(saved.id)
    return {
      alias: saved.alias,
      group: saved.group === null ? null : {
        id: digest([saved.site, saved.group]), label: saved.group, siteId: saved.site,
      },
      owner: saved.owner,
      tags: device.site === saved.site && device.generation === saved.generation ? JSON.parse(saved.tags) : [],
      ...(admin ? { editVersion: version(saved) } : {}),
    }
  }

  return {
    project(id, admin) {
      return project(find.get(id), admin)
    },
    projectScoped(ids, admin) {
      if (!ids.length) return new Map()
      return new Map(findScoped.all(JSON.stringify(ids)).map(saved => [saved.id, project(saved, admin)]))
    },
    history(id, asOf, admin) {
      if (!admin) return { kind: 'missing', reason: 'forbidden', observedAt: null }
      return {
        kind: 'observed',
        observedAt: asOf,
        value: recent.all(find.get(id).binding).map(row => ({
          receivedAt: row.received_at,
          summary: `${row.actor} · ${JSON.parse(row.fields).map(field => labels[field]).join(', ')} 변경`,
        })),
      }
    },
    receipt: receipts.read,
    assign(scope, body, operationId) {
      const { configured, admin, allowed } = scope
      if (!admin) fail(403, 'forbidden')
      if (operationId !== undefined) {
        if (!isOperationId(operationId)) invalid()
        const previous = receipts.replay(scope, operationId, body)
        if (previous) return previous
      }
      const { targets, changes } = parse(body)
      let site
      const pending = targets.map(target => {
        const device = devices.get(target.id)
        const active = device && allowed.has(device.site) && findActive.get(target.id)
        if (!isCurrentInstallation(device, active)) fail(404, 'not-found')
        if (site !== undefined && site !== device.site) invalid()
        site = device.site
        const saved = find.get(target.id)
        if (!saved || saved.site !== site || saved.generation !== active.generation ||
            !isOperationId(saved.binding) || target.editVersion !== version(saved)) fail(409, 'stale-assignment')
        const fields = Object.keys(changes).filter(field => saved[field] !== changes[field])
        return { saved, fields }
      })
      const now = new Date().toISOString()
      let updated = 0
      for (const entry of pending) {
        const { saved, fields } = entry
        if (!fields.length) continue
        const next = { ...saved, ...changes }
        if (save.run(next.alias, next.group, next.owner, saved.id).changes !== 1) {
          throw new Error('assignment update failed')
        }
        if (fields.includes('group') && remainingWatchScope.get(saved.binding)) {
          throw new Error('assignment watch scope revocation failed')
        }
        if (fields.includes('tags') && saveTags.run(saved.binding, next.tags).changes !== 1) {
          throw new Error('assignment tags write failed')
        }
        const history = log.run(saved.binding, saved.id, saved.generation, configured.id, now, JSON.stringify(fields))
        if (history.changes !== 1) {
          throw new Error('assignment history insertion failed')
        }
        entry.sequence = history.lastInsertRowid
        updated++
      }
      if (operationId !== undefined) {
        receipts.save(configured, body, {
          operationId, completedAt: now, updated,
          targets: pending.map(({ saved, fields }) => ({
            id: saved.id, generation: saved.generation, binding: saved.binding,
            outcome: fields.length ? 'updated' : 'unchanged',
          })),
        })
      }
      verify(pending, changes, configured.id, now)
      return { updated }
    },
  }
}
