import { requireReportWrite } from './report-write.mjs'
import { createViewOnlyReader } from './view-only-observation.mjs'

const viewOnlyModule = 'session.view-only'
const modules = ['terminal', 'clipboard.text-image', viewOnlyModule]
const fields = ['version', 'local', 'effective']

function isRecord(value) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
}

export function validPolicyObservation(observation) {
  if (!isRecord(observation)) return false
  const keys = Reflect.ownKeys(observation)
  return keys.length > 0 && keys.every(module => {
    if (!modules.includes(module)) return false
    const entry = observation[module]
    return isRecord(entry) &&
      Reflect.ownKeys(entry).length === fields.length &&
      fields.every(field => Object.hasOwn(entry, field)) &&
      Number.isSafeInteger(entry.version) && entry.version > 0 &&
      ['allow', 'deny'].includes(entry.local) &&
      ['allow', 'approval_required', 'deny'].includes(entry.effective) &&
      (entry.local !== 'deny' || entry.effective === 'deny')
  })
}

export function reconcilePolicyObservations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_policy_observation (
      binding TEXT PRIMARY KEY,
      sequence INTEGER NOT NULL,
      observation TEXT NOT NULL
    ) STRICT;
    DELETE FROM report_policy_observation
    WHERE NOT EXISTS (
      SELECT 1 FROM assignment AS a
      JOIN installation AS i ON i.id = a.id AND i.generation = a.generation
      WHERE a.binding = report_policy_observation.binding
        AND i.sequence = report_policy_observation.sequence
        AND i.active = 1 AND i.received_at IS NOT NULL
    );
  `)
}

export function createPolicyObservations(db) {
  const readViewOnly = createViewOnlyReader(db, validPolicyObservation)
  const find = db.prepare(`
    SELECT a.id, entry.value AS observation, i.received_at AS receivedAt
    FROM json_each(?) AS requested
    JOIN assignment AS a ON a.id = requested.value
    JOIN installation AS i ON i.id = a.id AND i.generation = a.generation
    JOIN report_policy_observation AS p ON p.binding = a.binding AND p.sequence = i.sequence
    JOIN json_each(p.observation) AS entry ON entry.key = ?
    WHERE i.active = 1 AND i.received_at IS NOT NULL
  `)
  const save = db.prepare(`
    INSERT INTO report_policy_observation (binding, sequence, observation) VALUES (?, ?, ?)
    ON CONFLICT(binding) DO UPDATE SET sequence = excluded.sequence, observation = excluded.observation
  `)
  const remove = db.prepare('DELETE FROM report_policy_observation WHERE binding = ?')

  return {
    write(binding, sequence, observation) {
      if (observation === undefined) remove.run(binding)
      else requireReportWrite(save.run(binding, sequence, JSON.stringify(observation)))
    },
    readMany(ids, module) {
      if (ids.length === 0) return new Map()
      if (module === viewOnlyModule) return readViewOnly(ids)
      return new Map(find.all(JSON.stringify(ids), module).map(({ id, observation, receivedAt }) =>
        [id, { ...JSON.parse(observation), receivedAt }],
      ))
    },
  }
}
