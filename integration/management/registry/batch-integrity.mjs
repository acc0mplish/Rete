export function prepareBatchIntegrity(db) {
  const starts = db.prepare(`
    SELECT actor_hash, recorded_at,
      CASE WHEN target_count BETWEEN 1 AND 100 THEN target_count END AS target_count
    FROM report_watch_batch_audit
    WHERE operation_id = ? AND action = 'start'
    LIMIT 2
  `)
  const targets = db.prepare(`
    SELECT CASE WHEN t.ordinal BETWEEN 0 AND 99 THEN t.ordinal END AS ordinal,
      t.id,
      CASE WHEN t.generation BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER} THEN t.generation END AS generation,
      t.binding, t.watch_id, t.exclusion,
      w.operation_id AS matching_watch, w.state, w.started_at, w.expires_at
    FROM report_watch_batch_target AS t
    LEFT JOIN report_watch AS w ON w.operation_id = t.watch_id
      AND w.actor_hash = ? AND w.started_at = ?
      AND w.id = t.id AND w.generation = t.generation AND w.binding = t.binding
    WHERE t.operation_id = ?
    ORDER BY t.ordinal
    LIMIT 101
  `)

  function readTargets(batch, count) {
    if (!Number.isInteger(count) || count < 1 || count > 100) return null
    const rows = targets.all(batch.actor_hash, batch.started_at, batch.operation_id)
    if (rows.length !== count || new Set(rows.map(row => row.id)).size !== count) return null
    return rows.every((row, ordinal) => row.ordinal === ordinal && validTarget(row)) ? rows : null
  }

  return {
    readExisting(batch) {
      const records = starts.all(batch.operation_id)
      const [start] = records
      if (records.length !== 1 || start.actor_hash !== batch.actor_hash ||
          start.recorded_at !== batch.started_at) return null
      return readTargets(batch, start.target_count)
    },
  }
}

function validTarget({ generation, watch_id, matching_watch, exclusion }) {
  if (generation === null) return false
  return watch_id === null
    ? exclusion === 'suspended' || exclusion === 'busy'
    : exclusion === null && matching_watch === watch_id
}
