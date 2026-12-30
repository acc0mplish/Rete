import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { parseMode, runRecoveryWindow, verifyTiming } from './report-recovery-window.mjs'
import { openRecoveryQueue, queueManifest } from './report-recovery-queue.mjs'

test('the real outage requires an explicit --full', () => {
  assert.equal(parseMode([]), 'smoke')
  assert.equal(parseMode(['--full']), 'full')
  assert.throws(() => parseMode(['--full', '--full']), /Usage/)
  assert.throws(() => parseMode(['--smoke']), /Usage/)
})

test('timing guard rejects missing, bunched and late reports', () => {
  assert.equal(verifyTiming([50, 100, 150], 3).achievedPerSecond, 20)
  assert.throws(() => verifyTiming([50, 100], 3), /missing or duplicate/)
  assert.throws(() => verifyTiming([50, 50, 150], 3), /missed its/)
  assert.throws(() => verifyTiming([50, 141, 150], 3), /missed its/)
})

test('reopened queue detects missing rows, position gaps, payload changes and duplicate IDs', () => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-recovery-queue-test-'))
  const path = join(directory, 'pending.sqlite')
  const items = [{ key: 'first', value: 1 }, { key: 'second', value: 2 }]
  const manifest = queueManifest(items)
  try {
    assert.throws(() => openRecoveryQueue(join(directory, 'duplicate.sqlite'), [items[0], items[0]]),
      /UNIQUE constraint failed/)
    openRecoveryQueue(path, items).close()
    const edit = new DatabaseSync(path)
    try {
      const queue = openRecoveryQueue(path)
      try {
        assert.equal(queue.verify(manifest), 2)
        edit.exec('UPDATE pending SET position = 3 WHERE position = 2')
        assert.throws(() => queue.verify(manifest), /position gap/)
        edit.exec("UPDATE pending SET position = 2, payload = '{}' WHERE position = 3")
        assert.throws(() => queue.verify(manifest), /payload mismatch/)
        edit.exec('DELETE FROM pending WHERE position = 2')
        assert.throws(() => queue.verify(manifest), /missing or unexpected/)
        assert.throws(() => queue.drainOne(1, () => { throw new Error('registry failed') }), /registry failed/)
        assert.equal(queue.verify(manifest.slice(0, 1)), 1)
      } finally {
        queue.close()
      }
    } finally {
      edit.close()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('deterministic smoke reopens pending items and reconciles real registry evidence', async () => {
  const result = await runRecoveryWindow()
  assert.equal(result.simulated, true)
  assert.equal(result.outage.clockElapsedMs, 1_800_000)
  assert.equal(result.outage.realElapsedMs, null)
  assert.equal(result.recovery.withinBudget, null)
  assert.deepEqual(result.queue, { queued: 4, reopened: 4, drained: 4, pending: 0 })
  assert.deepEqual(result.work.held.map(({ watch, attempt, sequence, generation }) =>
    [watch, attempt, sequence, generation]), [
    ['expired', 'expired', null, 7], ['expired', 'checking', null, 7],
  ])
  assert.equal(result.work.receivedControl.watch, 'received')
  assert.equal(result.work.receivedControl.attempt, 'received')
  assert.equal(result.work.receivedControl.sequence, 1)
  assert.equal(result.audit.batches, 2)
  assert.equal(result.audit.accepted, 8)
  assert.equal(result.audit.duplicateRecordsVerified, 8)
  assert.equal(result.audit.next, 9)
  assert.equal(result.normal.accepted, 4)
  assert.equal(result.normal.achievedPerSecond, 20)
})
