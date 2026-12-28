import { isOperationId, snapshotHash } from './receipts.mjs'
import { fail } from './validation.mjs'

const missing = () => fail(404, 'not-found')
const retryable = new Set(['expired', 'interrupted', 'cancelled'])

function timestamp(value) {
  if (typeof value !== 'string' || value.length !== 24) return NaN
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN
}

function summary(batch, rows) {
  if (!isOperationId(batch.operation_id) || !Number.isFinite(timestamp(batch.started_at)) ||
      rows.some(row => row.watch_id !== null && !isOperationId(row.watch_id))) missing()
  return {
    operationId: batch.operation_id, startedAt: batch.started_at,
    snapshotHash: snapshotHash(rows), targetCount: rows.length,
  }
}

export function reconcileBatchLinks(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS report_watch_batch_retry_parent
      ON report_watch_batch_retry (parent_operation_id, operation_id)
  `)
}

export function createBatchLinks(db, find, authorize) {
  const incoming = db.prepare('SELECT * FROM report_watch_batch_retry WHERE operation_id = ?')
  const outgoing = db.prepare(`
    SELECT * FROM report_watch_batch_retry WHERE parent_operation_id = ? LIMIT 101
  `)
  const parentRead = db.prepare(`
    SELECT 1 FROM report_watch_batch_audit
    WHERE operation_id = ? AND actor_hash = ? AND recorded_at = ? AND action = 'read' AND target_count = ?
    LIMIT 1
  `)
  const deviceRead = db.prepare(`
    SELECT 1 FROM report_watch_device_audit
    WHERE operation_id = ? AND actor_hash = ? AND recorded_at = ? AND id = ? AND generation = ?
    LIMIT 1
  `)
  const precedingWatch = db.prepare(`
    SELECT parent.operation_id, parent.finished_at
    FROM report_watch AS child JOIN report_watch AS parent ON parent.ordinal = (
      SELECT ordinal FROM report_watch
      WHERE binding = child.binding AND ordinal < child.ordinal
      ORDER BY ordinal DESC LIMIT 1
    )
    WHERE child.operation_id = ? AND parent.baseline_sequence = child.baseline_sequence
  `)

  function validateLink(link, parent, child) {
    const checked = timestamp(link.checked_at)
    const started = timestamp(parent.item.startedAt)
    const age = timestamp(child.item.startedAt) - checked
    const { operationId, snapshotHash: hash, targetCount } = parent.item
    const actor = parent.batch.actor_hash
    if (!(started <= checked && age >= 0 && age <= 120_000) ||
        link.parent_snapshot_hash !== hash ||
        !parentRead.get(operationId, actor, link.checked_at, targetCount)) missing()

    const parentTargets = new Map(parent.rows.map(row => [row.id, row]))
    let previous = -1
    for (const row of child.rows) {
      const original = parentTargets.get(row.id)
      if (!original || original.ordinal <= previous || original.generation !== row.generation ||
          original.binding !== row.binding || original.exclusion !== null || row.exclusion !== null ||
          !retryable.has(original.state) || row.watch_id === original.watch_id) missing()

      const watch = precedingWatch.get(row.watch_id)
      const finished = timestamp(watch?.finished_at)
      if (watch?.operation_id !== original.watch_id || !(started <= finished && finished <= checked) ||
          !deviceRead.get(operationId, actor, link.checked_at, row.id, row.generation)) missing()
      previous = original.ordinal
    }
  }

  return (access, batch, rows, actor) => {
    const current = { batch, rows, item: summary(batch, rows) }
    const id = current.item.operationId
    const seen = new Set([id])
    function load(operationId) {
      if (!isOperationId(operationId) || seen.has(operationId)) missing()
      seen.add(operationId)
      const related = find.get(operationId)
      const targets = authorize(access, related, actor)
      return { batch: related, rows: targets, item: summary(related, targets) }
    }

    const parentLink = incoming.get(id)
    const childLinks = outgoing.all(id)
    if (childLinks.length > rows.length) missing()
    const parent = parentLink ? load(parentLink.parent_operation_id) : null
    if (parent) validateLink(parentLink, parent, current)

    const childTargets = new Set()
    const children = childLinks.map(link => {
      const child = load(link.operation_id)
      validateLink(link, current, child)
      for (const { id } of child.rows) {
        if (childTargets.has(id)) missing()
        childTargets.add(id)
      }
      return child
    })
    children.sort((a, b) => {
      if (a.item.startedAt !== b.item.startedAt) return a.item.startedAt > b.item.startedAt ? -1 : 1
      return a.item.operationId < b.item.operationId ? -1 : 1
    })
    return {
      links: { parent: parent?.item ?? null, children: children.map(child => child.item) },
      related: parent ? [parent, ...children] : children,
    }
  }
}
