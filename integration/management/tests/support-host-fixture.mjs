import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createSyntheticSupport } from '../registry/support-session.mjs'

const organizationId = 'synthetic'
const generation = 1
export const operator = { organizationId, generation, kind: 'operator', id: 'owner', siteIds: new Set(['west']) }
export const host = { organizationId, generation, kind: 'host', id: 'host' }
const sessions = ['direct', 'relay'].map(id => ({
  id, siteId: 'west', transport: id, operatorId: operator.id, hostId: host.id, userId: 'user',
  grant: { id: 'grant', expiresAt: 90_000, operations: ['input', 'transfer'] },
}))

export function openHostController(db, options = {}) {
  return createSyntheticSupport({
    db, organizationId, generation, sessions, now: () => 1000, monotonicNow: () => 1000,
    independentHost: true, ...options,
  })
}

export function hostFixture(t, { persistent = false } = {}) {
  const directory = persistent ? mkdtempSync(join(tmpdir(), 'rete-host-fixture-')) : null
  let db
  let support
  const connected = new Map()
  function open(options = {}) {
    db?.close()
    db = new DatabaseSync(directory ? join(directory, 'support.sqlite') : ':memory:')
    return support = openHostController(db, options)
  }
  open()
  t.after(async () => {
    try {
      await Promise.all([...connected.values()].map(close => close()))
    } finally {
      db.close()
      if (directory) rmSync(directory, { recursive: true, force: true })
    }
  })

  return {
    path: directory && join(directory, 'support.sqlite'),
    get support() { return support },
    open,
    advanceGeneration() {
      const replacement = new DatabaseSync(join(directory, 'support.sqlite'))
      try {
        createSyntheticSupport({ db: replacement, organizationId, generation: generation + 1, sessions })
      } finally {
        replacement.close()
      }
    },
    connect(id) {
      connected.set(id, support.connectHostFixture(host, id))
    },
    async close(id) {
      await support.closeHostFixture(host, id)
      connected.delete(id)
    },
    queue(id, kind) {
      const action = { userId: 'user', hostId: host.id, operation: kind, parameters: {} }
      const { id: consentId } = support.requestConsent(operator, id, action)
      support.decideConsent(host, id, consentId, action, 'approve')
      support.openChannel(operator, id, kind, consentId)
      support.queueFrame(operator, id, kind)
    },
    deliver(id, kind) {
      assert.equal(support.deliverHostFrame(host, id, kind), true)
    },
  }
}
