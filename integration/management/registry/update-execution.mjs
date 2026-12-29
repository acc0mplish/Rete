import { matchesVerifiedUpdateArtifact, updateArtifactPolicy } from './update-artifact.mjs'
import { updateRowsById } from './update-preview.mjs'

export function matchesUpdateExecution(confirmation, evidence, now) {
  if (evidence?.attemptId !== confirmation.id || evidence.checkedAt !== now) return false
  const rows = updateRowsById(evidence.targets, confirmation.targets, true)
  return Boolean(rows && confirmation.targets.every(target => {
    const row = rows.get(target.id)
    return row.generation === target.generation && row.busy === false &&
      matchesVerifiedUpdateArtifact(target, row.verification)
  }))
}

// One durable fence per cutoff. A subsequent invocation can record a hold,
// but cannot publish a positive result from a consumed cutoff.
export function openUpdateExecution(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS main.synthetic_update_artifact_pin (
      id TEXT PRIMARY KEY REFERENCES synthetic_update_attempt(id), policy TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS main.synthetic_update_rejection (
      id TEXT PRIMARY KEY REFERENCES synthetic_update_attempt(id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS main.synthetic_update_cutoff_started (
      id TEXT PRIMARY KEY REFERENCES synthetic_update_attempt(id)
    ) STRICT;
  `)
  const find = db.prepare('SELECT 1 FROM main.synthetic_update_cutoff_started WHERE id = ?')
  const insert = db.prepare('INSERT INTO main.synthetic_update_cutoff_started VALUES (?)')
  const rejection = db.prepare('SELECT 1 FROM main.synthetic_update_rejection WHERE id = ?')
  const deny = db.prepare('INSERT INTO main.synthetic_update_rejection VALUES (?)')
  const readPin = db.prepare('SELECT policy FROM main.synthetic_update_artifact_pin WHERE id = ?')
  const writePin = db.prepare('INSERT INTO main.synthetic_update_artifact_pin VALUES (?, ?)')
  const encodePolicy = confirmation => JSON.stringify(confirmation.targets.map(target =>
    [target.id, target.generation, updateArtifactPolicy(target)]))
  return {
    pin(confirmation) {
      const policy = encodePolicy(confirmation)
      if (writePin.run(confirmation.id, policy).changes !== 1 ||
          readPin.get(confirmation.id)?.policy !== policy) throw new Error('update-approval-unavailable')
    },
    matches(confirmation, evidence, now) {
      return readPin.get(confirmation.id)?.policy === encodePolicy(confirmation) &&
        matchesUpdateExecution(confirmation, evidence, now)
    },
    rejected: id => Boolean(rejection.get(id)),
    reject(id) {
      if (!rejection.get(id) && (deny.run(id).changes !== 1 || !rejection.get(id))) {
        throw new Error('update-rejection-unavailable')
      }
    },
    started: id => Boolean(find.get(id)),
    start(id) {
      if (find.get(id)) return false
      if (insert.run(id).changes !== 1 || !find.get(id)) throw new Error('update-cutoff-unavailable')
      return true
    },
  }
}
