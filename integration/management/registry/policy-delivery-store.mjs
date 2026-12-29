import { policyTransaction } from './policy-receipts.mjs'
import { fail } from './validation.mjs'

export function createDeliveryStore(db) {
  policyTransaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS main.policy_delivery_acceptance (
      organization_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK (generation > 0),
      version INTEGER NOT NULL CHECK (version > 0),
      digest TEXT NOT NULL,
      scope TEXT NOT NULL,
      accepted_at INTEGER NOT NULL,
      PRIMARY KEY (organization_id, device_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS main.policy_delivery_acknowledgement (
      organization_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      version INTEGER NOT NULL,
      digest TEXT NOT NULL,
      acknowledged_at INTEGER NOT NULL,
      PRIMARY KEY (organization_id, device_id, version)
    ) STRICT;
  `))
  const acceptance = db.prepare(`
    SELECT generation, version, digest, scope, accepted_at AS acceptedAt
    FROM main.policy_delivery_acceptance WHERE organization_id = ? AND device_id = ?
  `)
  const acknowledge = db.prepare(`
    INSERT INTO main.policy_delivery_acknowledgement VALUES (?, ?, ?, ?, ?, ?)
  `)
  const acknowledgement = db.prepare(`
    SELECT generation, digest, acknowledged_at AS acknowledgedAt
    FROM main.policy_delivery_acknowledgement
    WHERE organization_id = ? AND device_id = ? AND version = ?
  `)
  const accept = db.prepare(`
    INSERT INTO main.policy_delivery_acceptance VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (organization_id, device_id) DO UPDATE SET generation = excluded.generation,
      version = excluded.version, digest = excluded.digest, scope = excluded.scope,
      accepted_at = excluded.accepted_at
    WHERE excluded.generation >= generation AND excluded.version > version
  `)

  function write(statement, ...params) {
    if (!db.isTransaction || statement.run(...params).changes !== 1) fail(503, 'policy-delivery-unavailable')
  }

  return {
    acceptance: (...key) => acceptance.get(...key),
    acknowledgement: (...key) => acknowledgement.get(...key),
    accept: (...params) => write(accept, ...params),
    acknowledge: (...params) => write(acknowledge, ...params),
  }
}
