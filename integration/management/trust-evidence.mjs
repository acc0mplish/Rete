import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseTrustCheckpoint } from './registry/trust-rollout-config.mjs'

const schema = `
  CREATE TABLE trust_evidence_organization (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    organization_id TEXT NOT NULL
  ) STRICT;
  CREATE TABLE trust_evidence (
    revision INTEGER PRIMARY KEY CHECK (revision > 0),
    previous_key_id TEXT NOT NULL,
    target_key_id TEXT NOT NULL,
    retired_key_ids TEXT NOT NULL
  ) STRICT;
  CREATE TRIGGER trust_evidence_no_update BEFORE UPDATE ON trust_evidence
    BEGIN SELECT RAISE(ABORT, 'Trust evidence is append-only'); END;
  CREATE TRIGGER trust_evidence_no_delete BEFORE DELETE ON trust_evidence
    BEGIN SELECT RAISE(ABORT, 'Trust evidence is append-only'); END;
  CREATE TRIGGER trust_evidence_no_replace BEFORE INSERT ON trust_evidence
    WHEN EXISTS (SELECT 1 FROM trust_evidence WHERE revision = NEW.revision)
    BEGIN SELECT RAISE(ABORT, 'Trust evidence is append-only'); END;
  CREATE TRIGGER trust_evidence_org_no_update BEFORE UPDATE ON trust_evidence_organization
    BEGIN SELECT RAISE(ABORT, 'Trust evidence organization is immutable'); END;
  CREATE TRIGGER trust_evidence_org_no_delete BEFORE DELETE ON trust_evidence_organization
    BEGIN SELECT RAISE(ABORT, 'Trust evidence organization is immutable'); END;
  CREATE TRIGGER trust_evidence_org_no_replace BEFORE INSERT ON trust_evidence_organization
    WHEN EXISTS (SELECT 1 FROM trust_evidence_organization)
    BEGIN SELECT RAISE(ABORT, 'Trust evidence organization is immutable'); END;
`

function transact(db, operation) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

function sameCheckpoint(left, right) {
  return left.previousKeyId === right.previousKeyId && left.targetKeyId === right.targetKeyId &&
    left.retired.size === right.retired.size && [...left.retired].every(id => right.retired.has(id))
}

function checkTransition(previous, next) {
  if (next.revision !== previous.revision + 1 || next.previousKeyId !== previous.targetKeyId ||
      !next.retired.has(previous.previousKeyId) || [...previous.retired].some(id => !next.retired.has(id))) {
    throw new Error('Invalid trust evidence transition')
  }
}

// Only a trusted local caller may append independently verified checkpoint data.
// The first verified checkpoint establishes the baseline and may start at any valid revision.
export function openTrustEvidence(path, organizationId) {
  if (typeof path !== 'string' || !path.trim() || path.includes('\0') ||
      path === ':memory:' || path.startsWith('file:') ||
      typeof organizationId !== 'string' || !/^[A-Za-z0-9_-]{1,64}(?![\s\S])/.test(organizationId)) {
    throw new Error('Invalid trust evidence ledger configuration')
  }
  const db = new DatabaseSync(resolve(path))
  try {
    transact(db, () => {
      const tables = db.prepare("SELECT name, type FROM sqlite_schema WHERE type IN ('table', 'view')").all()
      if (tables.length === 0) {
        db.exec(schema)
        db.prepare('INSERT INTO trust_evidence_organization VALUES (1, ?)').run(organizationId)
      } else if (tables.length !== 2 || tables.some(({ type }) => type !== 'table') ||
          !tables.some(({ name }) => name === 'trust_evidence') ||
          !tables.some(({ name }) => name === 'trust_evidence_organization')) {
        throw new Error('Invalid trust evidence ledger schema')
      }
      const organizations = db.prepare('SELECT singleton, organization_id FROM trust_evidence_organization').all()
      if (organizations.length !== 1 || organizations[0].singleton !== 1 ||
          organizations[0].organization_id !== organizationId) {
        throw new Error('Trust evidence organization mismatch')
      }
    })
    const history = db.prepare(`
      SELECT revision, previous_key_id, target_key_id, retired_key_ids
      FROM trust_evidence ORDER BY revision
    `)
    const insert = db.prepare(`
      INSERT INTO trust_evidence (revision, previous_key_id, target_key_id, retired_key_ids)
      VALUES (?, ?, ?, ?)
    `)

    function latest() {
      let previous
      for (const row of history.iterate()) {
        const next = parseTrustCheckpoint({
          organizationId, revision: row.revision,
          previousKeyId: row.previous_key_id, targetKeyId: row.target_key_id,
          retiredKeyIds: JSON.parse(row.retired_key_ids),
        })
        if (!next) throw new Error('Invalid stored trust evidence')
        if (previous) checkTransition(previous, next)
        previous = next
      }
      return previous
    }

    return Object.freeze({
      append(evidence) {
        const next = parseTrustCheckpoint(evidence)
        if (!next || next.organizationId !== organizationId) throw new Error('Invalid trust evidence')
        return transact(db, () => {
          const previous = latest()
          if (previous && next.revision < previous.revision) throw new Error('Trust evidence rollback')
          if (previous && next.revision === previous.revision) {
            if (!sameCheckpoint(previous, next)) throw new Error('Divergent trust evidence')
            return false
          }
          if (previous) checkTransition(previous, next)
          if (insert.run(next.revision, next.previousKeyId, next.targetKeyId,
            JSON.stringify([...next.retired].sort())).changes !== 1) {
            throw new Error('Trust evidence append failed')
          }
          return true
        })
      },
      trustCheckpointProvider(requestedOrganizationId) {
        if (requestedOrganizationId !== organizationId) return undefined
        const checkpoint = latest()
        if (!checkpoint) return undefined
        const { retired, ...fields } = checkpoint
        return { ...fields, retiredKeyIds: [...retired] }
      },
      close: () => db.close(),
    })
  } catch (error) {
    db.close()
    throw error
  }
}
