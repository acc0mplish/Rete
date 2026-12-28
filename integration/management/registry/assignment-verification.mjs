const assignmentFields = ['alias', 'group', 'owner', 'tags']

export function createAssignmentVerifier(db) {
  const findAssignment = db.prepare(`
    SELECT assignment.*, COALESCE(assignment_tags.tags, '[]') AS tags
    FROM assignment LEFT JOIN assignment_tags USING (binding)
    WHERE assignment.id = ?
  `)
  const findHistory = db.prepare(`
    SELECT binding, id, generation, actor, received_at, fields
    FROM assignment_history WHERE sequence = ?
  `)
  const remainingWatchScope = db.prepare('SELECT 1 FROM report_watch_scope WHERE binding = ? LIMIT 1')

  return function verify(entries, changes, actor, now) {
    for (const { saved, fields, sequence } of entries) {
      const current = findAssignment.get(saved.id)
      const expected = { ...saved, ...changes }
      const version = saved.version + (fields.length ? 1 : 0)
      if (!current || current.id !== saved.id || current.site !== saved.site ||
          current.generation !== saved.generation || current.binding !== saved.binding ||
          current.version !== version || assignmentFields.some(field => current[field] !== expected[field])) {
        throw new Error('assignment verification failed')
      }

      if (!fields.length) continue
      const history = findHistory.get(sequence)
      if (!history || history.binding !== saved.binding || history.id !== saved.id ||
          history.generation !== saved.generation || history.actor !== actor ||
          history.received_at !== now || history.fields !== JSON.stringify(fields)) {
        throw new Error('assignment history verification failed')
      }
      if (fields.includes('group') && remainingWatchScope.get(saved.binding)) {
        throw new Error('assignment watch scope verification failed')
      }
    }
  }
}
