import { createOrganizationGuard } from './binding-integrity.mjs'
import {
  installationEventConstraint, nextInstallationState, positiveInteger,
} from './installation-transitions.mjs'
import {
  installationScopeAllows, lifecycleRequest, restoreLifecycleHistory, retirementEventConstraint,
} from './installation-retirement.mjs'
import { isOperationId } from './receipts.mjs'
import { fail, isDeviceId, isSiteId } from './validation.mjs'

const missing = () => fail(404, 'not-found')
const unavailable = () => fail(503, 'unavailable')
const maxSafe = Number.MAX_SAFE_INTEGER
const stream = 'organization_id = ? AND id = ? AND generation = ?'

function transaction(db, begin, run) {
  db.exec(begin)
  try {
    const result = run()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function project(row) {
  return {
    revision: row.revision, operationId: row.operation_id, action: row.action, state: row.state,
    proof: { kind: row.proof_kind, reference: row.proof_reference },
  }
}

// Internal synthetic caller supplies an already resolved organization and site scope.
export function createInstallationLifecycle(db, organizationId) {
  const checkOrganization = createOrganizationGuard(db, organizationId)
  const lookup = db.prepare(`
    SELECT a.binding, e.sequence, e.kind,
      EXISTS (SELECT 1 FROM enrollment_event AS prior
        WHERE prior.id = i.id AND prior.generation < i.generation AND prior.sequence < e.sequence
      ) AS reenrolled
    FROM installation AS i
    JOIN used_certificate AS u ON u.fingerprint = i.fingerprint
    JOIN assignment AS a ON a.id = i.id AND a.generation = i.generation
    JOIN retired_assignment AS witness ON witness.id = a.id AND witness.generation = a.generation
      AND witness.binding = a.binding AND witness.site = a.site
    JOIN enrollment_event AS e ON e.sequence = (
      SELECT sequence FROM enrollment_event WHERE id = i.id ORDER BY sequence DESC LIMIT 1
    )
    WHERE i.active = 1 AND i.id = ? AND i.generation = ? AND a.site = ?
      AND e.generation = i.generation AND e.site = a.site
      AND e.kind IN ('registered', 'baseline', 'moved', 'replaced', 'reactivated')
  `)
  transaction(db, 'BEGIN IMMEDIATE', () => {
    checkOrganization()
    const savedSchema = db.prepare(
      "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'installation_lifecycle_event'",
    ).get()
    const migrate = savedSchema?.sql?.includes(`CHECK (${installationEventConstraint}),`)
    if (savedSchema && !migrate &&
        !savedSchema.sql?.includes(`CHECK (${installationEventConstraint} OR ${retirementEventConstraint}),`)) {
      unavailable()
    }
    if (migrate) {
      db.exec('ALTER TABLE installation_lifecycle_event RENAME TO installation_lifecycle_legacy')
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS installation_lifecycle_event (
        organization_id TEXT NOT NULL CHECK (length(organization_id) BETWEEN 1 AND 64),
        id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 64),
        generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND ${maxSafe}),
        binding TEXT NOT NULL CHECK (length(binding) = 36),
        enrollment_sequence INTEGER NOT NULL CHECK (enrollment_sequence BETWEEN 1 AND ${maxSafe}),
        revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND ${maxSafe}),
        operation_id TEXT NOT NULL CHECK (length(operation_id) = 36),
        action TEXT NOT NULL,
        state TEXT NOT NULL,
        proof_kind TEXT NOT NULL,
        proof_reference TEXT NOT NULL CHECK (length(proof_reference) = 36),
        CHECK (${installationEventConstraint} OR ${retirementEventConstraint}),
        PRIMARY KEY (organization_id, id, generation, revision),
        UNIQUE (organization_id, id, generation, operation_id),
        UNIQUE (organization_id, id, generation, proof_reference)
      ) STRICT, WITHOUT ROWID;
    `)
    if (migrate) {
      db.exec(`
        INSERT INTO installation_lifecycle_event SELECT * FROM installation_lifecycle_legacy;
        DROP TABLE installation_lifecycle_legacy;
      `)
    }
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS installation_lifecycle_append
        BEFORE INSERT ON installation_lifecycle_event
        WHEN NEW.revision <> 1 + COALESCE((
          SELECT revision FROM installation_lifecycle_event
          WHERE organization_id = NEW.organization_id AND id = NEW.id AND generation = NEW.generation
          ORDER BY revision DESC LIMIT 1
        ), 0) OR EXISTS (
          SELECT 1 FROM installation_lifecycle_event
          WHERE organization_id = NEW.organization_id AND id = NEW.id AND generation = NEW.generation
            AND (operation_id = NEW.operation_id OR proof_reference = NEW.proof_reference OR
              binding <> NEW.binding OR enrollment_sequence <> NEW.enrollment_sequence)
        )
        BEGIN SELECT RAISE(ABORT, 'invalid installation lifecycle append'); END;
      CREATE TRIGGER IF NOT EXISTS installation_lifecycle_no_update
        BEFORE UPDATE ON installation_lifecycle_event
        BEGIN SELECT RAISE(ABORT, 'immutable installation lifecycle event'); END;
      CREATE TRIGGER IF NOT EXISTS installation_lifecycle_no_delete
        BEFORE DELETE ON installation_lifecycle_event
        BEGIN SELECT RAISE(ABORT, 'immutable installation lifecycle event'); END;
    `)
  })
  // The unique enrollment sequence also catches rows moved out of the stream by a damaged key.
  const events = db.prepare(`
    SELECT * FROM installation_lifecycle_event WHERE (${stream}) OR enrollment_sequence = ? ORDER BY revision
  `)
  const byRequest = db.prepare(`
    SELECT * FROM installation_lifecycle_event WHERE ${stream} AND operation_id = ?
  `)
  const byProof = db.prepare(`
    SELECT 1 FROM installation_lifecycle_event WHERE ${stream} AND proof_reference = ?
  `)
  const insert = db.prepare('INSERT INTO installation_lifecycle_event VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const total = db.prepare('SELECT total_changes() AS count')
  total.setReadBigInts(true)

  function resolve(access, target) {
    const { assetId, deviceId, siteId, generation } = target ?? {}
    if (!installationScopeAllows(access, organizationId, siteId) || !isSiteId(siteId) ||
        !isDeviceId(assetId) || assetId !== deviceId || !positiveInteger(generation)) missing()
    checkOrganization()
    const binding = lookup.get(deviceId, generation, siteId)
    if (!binding || !isOperationId(binding.binding) || !positiveInteger(binding.sequence)) missing()
    return { key: [organizationId, deviceId, generation], binding }
  }

  function history(key, binding, limit) {
    return restoreLifecycleHistory(events.iterate(...key, binding.sequence), key, binding, limit)
  }

  return {
    read(access, target) {
      return transaction(db, 'BEGIN', () => {
        const { key, binding } = resolve(access, target)
        const rows = history(key, binding, 20)
        if (!installationScopeAllows(access, organizationId, target.siteId)) missing()
        return {
          state: rows[0]?.state ?? 'installed',
          revision: rows[0]?.revision ?? 0,
          enrollment: {
            status: binding.reenrolled ? 're-enrolled' : 'registered',
            sequence: binding.sequence, kind: binding.kind,
          },
          events: rows.map(project),
        }
      })
    },
    record(access, target, input) {
      return transaction(db, 'BEGIN IMMEDIATE', () => {
        const { key, binding } = resolve(access, target)
        const [latest] = history(key, binding, 1)
        const request = lifecycleRequest(input)
        if (!installationScopeAllows(access, organizationId, target.siteId)) missing()
        if (request.enrollmentSequence !== binding.sequence) fail(409, 'stale-enrollment')
        const saved = byRequest.get(...key, request.operationId)
        if (saved) {
          if (saved.binding !== binding.binding || saved.enrollment_sequence !== binding.sequence) missing()
          if (saved.revision !== request.expectedRevision + 1 || saved.action !== request.action ||
              saved.proof_kind !== request.proofKind || saved.proof_reference !== request.proofReference) {
            fail(409, 'installation-replay-conflict')
          }
          return project(saved)
        }
        if (request.expectedRevision !== (latest?.revision ?? 0)) fail(409, 'stale-installation-revision')
        if (byProof.get(...key, request.proofReference)) fail(409, 'installation-proof-reused')
        const state = nextInstallationState(latest?.state ?? 'installed', request.rule)
        const revision = request.expectedRevision + 1
        const { count } = total.get()
        const result = insert.run(...key, binding.binding, binding.sequence, revision,
          request.operationId, request.action, state, request.proofKind, request.proofReference)
        const row = byRequest.get(...key, request.operationId)
        if (result.changes !== 1 || total.get().count - count !== 1n ||
            row?.revision !== revision || row.action !== request.action || row.state !== state ||
            row.binding !== binding.binding || row.enrollment_sequence !== binding.sequence ||
            row.proof_kind !== request.proofKind || row.proof_reference !== request.proofReference) unavailable()
        if (!installationScopeAllows(access, organizationId, target.siteId)) missing()
        return project(row)
      })
    },
  }
}
