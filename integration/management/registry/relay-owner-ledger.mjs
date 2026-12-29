import { createHash } from 'node:crypto'
import { createOrganizationGuard } from './binding-integrity.mjs'
import { unavailable } from './relay-incident-state.mjs'
import { createRelayOwnerStore } from './relay-owner-store.mjs'

export const ownerDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function fingerprint(rows) {
  return [rows.length, ownerDigest(rows)]
}

function manifest({ state, changes, reads }) {
  const orderedState = [...state.keys()].sort().map(episode => state.get(episode))
  return JSON.stringify([fingerprint(orderedState), fingerprint(changes), fingerprint(reads)])
}

export function createRelayOwnerLedger(db, organizationId) {
  const checkOrganization = createOrganizationGuard(db, organizationId)
  checkOrganization()
  const store = createRelayOwnerStore(db)

  function verifyAnchor(expected) {
    const rows = store.anchor()
    if (rows.length !== 1 || rows[0].singleton !== 1 ||
        rows[0].organization_id !== organizationId || rows[0].manifest !== expected) unavailable()
  }

  if (store.introduced) {
    store.initialize(organizationId, manifest({ state: new Map(), changes: [], reads: [] }))
  }

  function load(expected) {
    checkOrganization()
    const snapshot = store.snapshot()
    const actual = manifest(snapshot)
    if (expected !== undefined && actual !== expected) unavailable()
    verifyAnchor(actual)
    return snapshot
  }

  load()
  return {
    load,
    write(snapshot, operation) {
      const before = manifest(snapshot)
      operation(store)
      const expected = manifest(snapshot)
      store.advance(organizationId, before, expected)
      // Seal the intended rows, then independently read back every table in the same transaction.
      load(expected)
    },
  }
}
