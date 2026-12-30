const primaryRetryMs = 30_000
const fallbackMs = 60_000
const pendingMs = 30_000

export function createOutbox(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_incidents (
      organization TEXT NOT NULL, id TEXT NOT NULL, site TEXT NOT NULL,
      source TEXT NOT NULL, deviceId TEXT, openedAt INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'open', assignee TEXT,
      PRIMARY KEY (organization, id)
    );
    CREATE TABLE IF NOT EXISTS workflow_attempts (
      organization TEXT NOT NULL, id TEXT NOT NULL, route TEXT NOT NULL,
      attempt INTEGER NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL,
      PRIMARY KEY (organization, id, route, attempt),
      FOREIGN KEY (organization, id) REFERENCES workflow_incidents (organization, id)
    );
  `)
  const history = db.prepare(`
    SELECT route, attempt, at, status FROM workflow_attempts
    WHERE organization = ? AND id = ?
    ORDER BY at, rowid
  `)
  const expire = db.prepare(`
    UPDATE workflow_attempts SET status = 'unknown'
    WHERE organization = ? AND id = ? AND status = 'pending' AND at <= ?
  `)
  const insert = db.prepare(`
    INSERT INTO workflow_attempts (organization, id, route, attempt, at, status)
    VALUES (?, ?, ?, ?, ?, 'pending')
  `)
  const complete = db.prepare(`
    UPDATE workflow_attempts SET status = ?
    WHERE organization = ? AND id = ? AND route = ? AND attempt = ? AND status = 'pending'
  `)
  const find = db.prepare('SELECT state FROM workflow_incidents WHERE organization = ? AND id = ?')

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function claim(incident, at, dispatch) {
    return transaction(() => {
      const { organization, id, openedAt, source } = incident
      expire.run(organization, id, at - pendingMs)
      if (!dispatch || find.get(organization, id)?.state !== 'open' || at < openedAt) return null
      const attempts = history.all(organization, id)
      if (attempts.some(item => item.status === 'pending')) return null
      const primary = attempts.filter(item => item.route === 'primary')
      const fallback = attempts.some(item => item.route === 'fallback')
      const first = primary[0]
      let event = null
      if (!first) {
        event = { id, source, route: 'primary', attempt: 1 }
      } else if (!fallback && at - openedAt >= fallbackMs) {
        event = { id, source, route: 'fallback', attempt: 1 }
      } else if (primary.length === 1 && first.status === 'failed' && at - first.at >= primaryRetryMs) {
        event = { id, source, route: 'primary', attempt: 2 }
      }
      if (event) insert.run(organization, id, event.route, event.attempt, at)
      return event
    })
  }

  return {
    claim,
    history: (organization, id) => history.all(organization, id).map(item => ({ ...item })),
    expire: (organization, id, at) => expire.run(organization, id, at - pendingMs),
    complete: (incident, event, status) =>
      complete.run(status, incident.organization, event.id, event.route, event.attempt),
  }
}
