import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createSyntheticSupport } from './registry/support-session.mjs'

test('component evidence rolls back with a failed receipt and resumes across database reopen', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-stop-recovery-'))
  const identity = { organizationId: 'synthetic', generation: 1 }
  const operator = { ...identity, kind: 'operator', id: 'owner', siteIds: new Set(['site']) }
  const host = { ...identity, kind: 'host', id: 'host' }
  const session = {
    id: 'relay', siteId: 'site', transport: 'relay', operatorId: operator.id, hostId: host.id, userId: 'user',
    grant: { id: 'grant', expiresAt: 90_000, operations: ['assist'] },
  }
  let db
  function reopen() {
    db?.close()
    db = new DatabaseSync(join(directory, 'support.sqlite'))
    return createSyntheticSupport({ db, ...identity, sessions: [session] })
  }
  t.after(() => {
    db?.close()
    rmSync(directory, { recursive: true, force: true })
  })

  let support = reopen()
  const { id } = support.requestStop(operator, 'relay')
  support.receiveStop(host, 'relay', id, 'input')
  const read = () => db.prepare('SELECT state FROM support_session').get().state
  const partial = read()
  db.exec(`
    CREATE TEMP TRIGGER reject_receipt AFTER UPDATE ON support_session
    WHEN json_extract(NEW.state, '$.stop.receipt') IS NOT NULL
    BEGIN UPDATE support_session SET state = OLD.state WHERE id = NEW.id AND generation = NEW.generation; END;
  `)
  assert.throws(() => support.receiveStop(host, 'relay', id), { code: 'evidence-unavailable' })
  assert.equal(read(), partial)
  support = reopen()
  assert.equal(support.canReconnect(operator, 'relay'), false)
  assert.equal(read(), partial)
  assert.equal(support.receiveStop(host, 'relay', id, 'input').receipt, null)
  assert.equal(read(), partial)
  const receipt = support.receiveStop(host, 'relay', id)
  const durable = read()
  assert.equal(JSON.parse(durable).stop.effects.input, JSON.parse(partial).stop.effects.input)
  assert.equal(JSON.parse(durable).grantRevoked, true)
  support = reopen()
  assert.deepEqual(support.receiveStop(host, 'relay', id), receipt)
  assert.equal(read(), durable)

  db.exec(`
    CREATE TEMP TRIGGER reject_confirmation BEFORE UPDATE ON support_session
    WHEN json_extract(NEW.state, '$.stop.state') = 'terminated'
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => support.confirmStop(operator, 'relay', receipt), { code: 'evidence-unavailable' })
  assert.equal(read(), durable)
  support = reopen()
  assert.equal(support.listSessions(operator)[0].reason, 'awaiting-receipt')
  assert.equal(support.confirmStop(operator, 'relay', receipt).state, 'terminated')
  assert.equal(reopen().listSessions(operator)[0].reason, 'confirmed')
})
