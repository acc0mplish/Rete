import { createHash } from 'node:crypto'
import { actorHash } from './receipts.mjs'
import { fail, isDeviceId, isSiteId } from './validation.mjs'

const fields = new Set(['alias', 'group', 'owner', 'tags'])

function parseQuery(params) {
  if (!(params instanceof URLSearchParams)) fail(400, 'invalid-query')
  const siteId = params.get('site')
  const groupId = params.get('group')
  const field = params.get('field')
  const device = params.get('device')
  const count = [siteId, groupId, field, device].filter(value => value !== null).length
  if (params.size !== count || !isSiteId(siteId) ||
      (groupId !== null && !/^[0-9a-f]{64}$/.test(groupId)) ||
      (field !== null && !fields.has(field)) ||
      (device !== null && !isDeviceId(device))) fail(400, 'invalid-query')
  return { siteId, groupId, field, device }
}

function parseFields(encoded) {
  let parsed
  try {
    parsed = JSON.parse(encoded)
  } catch {
    throw new Error('invalid assignment history fields')
  }
  if (!Array.isArray(parsed) || parsed.length === 0 ||
      parsed.some(field => !fields.has(field)) || new Set(parsed).size !== parsed.length) {
    throw new Error('invalid assignment history fields')
  }
  return parsed
}

export function reconcileGroupChanges(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS group_changes_read_audit (
      organization_id TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      returned_count INTEGER NOT NULL CHECK (returned_count BETWEEN 0 AND 20)
    ) STRICT;
  `)
}

export function createGroupChanges(db, organizationId, readScopedDevices) {
  db.function('group_changes_has_field', { deterministic: true }, (encoded, field) =>
    Number(parseFields(encoded).includes(field)))

  const find = db.prepare(`
    SELECT h.id, h.generation, h.actor, h.received_at, h.fields
    FROM json_each(?) AS scoped
    CROSS JOIN assignment_history AS h ON h.binding = json_extract(scoped.value, '$[0]')
      AND h.id = json_extract(scoped.value, '$[1]')
      AND h.generation = json_extract(scoped.value, '$[2]')
    WHERE ? IS NULL OR group_changes_has_field(h.fields, ?)
    ORDER BY h.sequence DESC
    LIMIT 21
  `)
  const audit = db.prepare(`
    INSERT INTO group_changes_read_audit (organization_id, actor_hash, recorded_at, returned_count)
    VALUES (?, ?, ?, ?)
  `)

  return (access, params) => {
    if (!access.admin) fail(403, 'forbidden')
    const { siteId, groupId, field, device } = parseQuery(params)
    if (!access.allowed.has(siteId)) fail(404, 'not-found')

    const asOf = new Date().toISOString()
    let current = readScopedDevices(new Set([siteId]))
    if (groupId !== null) {
      current = current.filter(({ group_label }) => group_label !== null &&
        createHash('sha256').update(JSON.stringify([siteId, group_label])).digest('hex') === groupId)
      if (current.length === 0) fail(404, 'not-found')
    }
    const bindings = current.filter(saved => device === null || saved.id === device)
      .map(({ binding, id, generation }) => [binding, id, generation])
    const matches = find.all(JSON.stringify(bindings), field, field).map(row => ({
      id: row.id,
      generation: row.generation,
      actorId: row.actor,
      receivedAt: row.received_at,
      fields: parseFields(row.fields),
    }))
    const items = matches.slice(0, 20)
    const { changes } = audit.run(organizationId, actorHash(access.configured), asOf, items.length)
    if (changes !== 1) throw new Error('group changes audit insertion failed')
    return { scopeRevision: access.revision, asOf, siteId, groupId, field, device, hasMore: matches.length > 20, items }
  }
}
