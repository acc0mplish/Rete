import { prepareInstallationEnrollment } from './installation-ingress.mjs'
import { restoreLifecycleHistory } from './installation-retirement.mjs'
import { actorHash, isOperationId } from './receipts.mjs'
import { defaultTransact, loadSnapshot } from './rollout-retain.mjs'
import { loadRetry } from './rollout-retry.mjs'
import { fail } from './validation.mjs'

// Internal worker entry point. The admission row is the entire synthetic effect.
export function createRolloutAdmission({ db, organizationId, getAccess }) {
  const active = db.prepare(`
    SELECT i.generation, a.site, a.binding, a."group" AS group_label
    FROM installation AS i JOIN assignment AS a ON a.id = i.id AND a.generation = i.generation
    WHERE i.id = ? AND i.active = 1
  `)
  const enrollment = prepareInstallationEnrollment(db)
  const schema = db.prepare(`
    SELECT name, type FROM main.sqlite_schema
    WHERE name COLLATE NOCASE IN ('installation_lifecycle_event', 'installation_lifecycle_legacy')
  `)
  const done = db.prepare('SELECT 1 FROM rollout_admission WHERE operation_id = ? AND id = ?')
  const insert = db.prepare(`
    INSERT INTO rollout_admission (operation_id, parent_operation_id, id, generation, decided_at, decision)
    VALUES (?, ?, ?, ?, ?, ?)
  `)

  function lifecycle(target, site) {
    const bound = enrollment.get(target.id, target.generation, site)
    if (!bound || bound.binding !== target.binding || !Number.isSafeInteger(bound.sequence) ||
        bound.sequence < 1) return 'device-unavailable'
    const tables = schema.all()
    if (!tables.length) return null
    if (tables.length !== 1 || tables[0].name !== 'installation_lifecycle_event' ||
        tables[0].type !== 'table') return 'device-unavailable'
    const events = db.prepare(`
      SELECT * FROM main.installation_lifecycle_event
      WHERE (id = ? AND generation = ?) OR binding = ? OR enrollment_sequence = ?
      ORDER BY revision
    `)
    const key = [organizationId, target.id, target.generation]
    try {
      const [latest] = restoreLifecycleHistory(
        events.iterate(target.id, target.generation, target.binding, bound.sequence), key, bound, 1)
      if (!latest || latest.state === 'installed') return null
      return latest.state === 'paused' ? 'device-paused' : 'device-unavailable'
    } catch (error) {
      if (error.status !== 404) throw error
      return 'device-unavailable'
    }
  }

  function decide(snapshot, target, excluded) {
    let access
    try { access = getAccess() }
    catch (error) {
      if (error.status !== 401 && error.status !== 403) throw error
      return 'role-revoked'
    }
    if (!access?.admin || access.configured?.role !== 'admin' ||
        actorHash(access.configured) !== snapshot.actor_hash) return 'role-revoked'
    if (!access.allowed.has(snapshot.site_id)) return 'scope-changed'
    const current = active.get(target.id)
    if (!current || current.generation !== target.generation || current.binding !== target.binding)
      return 'registration-changed'
    if (current.site !== snapshot.site_id || current.group_label !== snapshot.group_label) return 'scope-changed'
    return lifecycle(target, current.site) ?? (excluded ? 'target-excluded' : 'simulated')
  }

  return function execute({ parentOperationId, operationId, snapshotHash }) {
    return defaultTransact(db, () => {
      const loaded = loadSnapshot(db, parentOperationId)
      if (!loaded || loaded.snapshot.organization_id !== organizationId) fail(404, 'not-found')
      const { snapshot, targets } = loaded
      if (!isOperationId(operationId) || snapshot.snapshot_hash !== snapshotHash)
        fail(409, 'stale-rollout-admission')
      const retry = operationId === parentOperationId ? null : loadRetry(db, operationId)
      if (operationId !== parentOperationId && retry?.retry.parent_operation_id !== parentOperationId)
        fail(409, 'stale-rollout-admission')
      for (const target of retry?.targets ?? targets) {
        if (done.get(operationId, target.id)) continue
        const decision = decide(snapshot, target, target.exclusion != null)
        if (insert.run(operationId, parentOperationId, target.id, target.generation,
          new Date().toISOString(), decision).changes !== 1) fail(503, 'unavailable')
      }
    })
  }
}
