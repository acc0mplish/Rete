import { updateArtifactPin } from './update-artifact.mjs'
import { matchesUpdatePreflight } from './update-preflight.mjs'
import { evaluateUpdateTargets } from './update-target-plan.mjs'

export { matchesUpdatePreflight as matchesUpdateExecution } from './update-preflight.mjs'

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
    [target.id, target.generation, updateArtifactPin(target)]))
  return {
    pin(confirmation) {
      const policy = encodePolicy(confirmation)
      if (writePin.run(confirmation.id, policy).changes !== 1 ||
          readPin.get(confirmation.id)?.policy !== policy) throw new Error('update-approval-unavailable')
    },
    evaluate(confirmation, preflight, now, live, matches, summary) {
      const pinned = live => readPin.get(confirmation.id)?.policy === encodePolicy(confirmation) && matches(live)
      if (!pinned(live)) return { summary, bindingValid: false }
      if (typeof preflight?.readTarget === 'function') {
        return evaluateUpdateTargets(confirmation, preflight, now, current => pinned(live) && pinned(current), summary)
      }
      return { summary, bindingValid: matchesUpdatePreflight(confirmation, preflight, now) && pinned(live) }
    },
    matchesPin(confirmation) {
      return typeof confirmation?.id === 'string' && Array.isArray(confirmation.targets) &&
        readPin.get(confirmation.id)?.policy === encodePolicy(confirmation)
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
