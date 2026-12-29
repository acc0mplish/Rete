import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { readTrustCheckpoint } from './registry/trust-checkpoint.mjs'
import { openTrustEvidence } from './trust-evidence.mjs'

const key = digit => digit.repeat(32)
const first = {
  organizationId: 'org', revision: 4, previousKeyId: key('a'), targetKeyId: key('b'),
  retiredKeyIds: [key('1'), key('2')],
}
const second = {
  organizationId: 'org', revision: 5, previousKeyId: key('b'), targetKeyId: key('c'),
  retiredKeyIds: [key('1'), key('2'), key('a')],
}
const unavailable = { status: 503, code: 'unavailable' }

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-trust-evidence-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return join(directory, 'evidence.sqlite')
}

function check(ledger, expected) {
  const { retiredKeyIds, ...fields } = expected
  assert.deepEqual(readTrustCheckpoint(ledger, 'org'), { ...fields, retired: new Set(retiredKeyIds) })
}

test('one organization can append verified evidence and reopen the file', t => {
  const path = setup(t)
  const ledger = openTrustEvidence(path, 'org')
  try {
    assert.throws(() => readTrustCheckpoint(ledger, 'org'), unavailable)
    assert.throws(() => openTrustEvidence(path, 'foreign'), /organization mismatch/)
    assert.equal(ledger.append(first), true)
    assert.equal(ledger.append({ ...first, retiredKeyIds: [...first.retiredKeyIds].reverse() }), false)
    check(ledger, first)
    assert.equal(ledger.append(second), true)
  } finally {
    ledger.close()
  }

  const reopened = openTrustEvidence(path, 'org')
  try {
    check(reopened, second)
    assert.throws(() => readTrustCheckpoint(reopened, 'foreign'), unavailable)
    assert.throws(() => reopened.append(first), /rollback/)
    check(reopened, second)
  } finally {
    reopened.close()
  }
})

test('invalid and divergent transitions leave the current evidence intact', t => {
  const ledger = openTrustEvidence(setup(t), 'org')
  try {
    ledger.append(first)
    for (const candidate of [
      { ...first, targetKeyId: key('c') },
      { ...first, previousKeyId: key('d') },
      { ...first, retiredKeyIds: [key('1'), key('3')] },
      { ...first, retiredKeyIds: [key('1')] },
      { ...first, retiredKeyIds: [...first.retiredKeyIds, key('3')] },
    ]) {
      assert.throws(() => ledger.append(candidate), /Divergent/)
      check(ledger, first)
    }
    for (const candidate of [
      { ...second, revision: 6 },
      { ...second, previousKeyId: key('d') },
      { ...second, retiredKeyIds: [key('1'), key('a')] },
      { ...second, retiredKeyIds: [...first.retiredKeyIds] },
      { ...second, targetKeyId: key('1'), retiredKeyIds: [key('2'), key('a')] },
    ]) {
      assert.throws(() => ledger.append(candidate), /transition/)
      check(ledger, first)
    }
    for (const candidate of [
      { ...second, organizationId: 'foreign' },
      { ...second, retiredKeyIds: [key('1'), key('1')] },
      { ...second, extra: true },
    ]) {
      assert.throws(() => ledger.append(candidate), /Invalid trust evidence/)
      check(ledger, first)
    }
    ledger.append(second)
    assert.throws(() => ledger.append({
      ...second, revision: 6, previousKeyId: key('c'), targetKeyId: key('a'),
      retiredKeyIds: [key('1'), key('2'), key('b')],
    }), /transition/)
    check(ledger, second)
  } finally {
    ledger.close()
  }
})

test('SQLite rejects updates, deletions, and replacements of recorded evidence', t => {
  const path = setup(t)
  const ledger = openTrustEvidence(path, 'org')
  try {
    ledger.append(first)
    const sql = new DatabaseSync(path)
    try {
      for (const statement of [
        'UPDATE trust_evidence SET revision = revision + 1',
        'DELETE FROM trust_evidence',
        'INSERT OR REPLACE INTO trust_evidence SELECT * FROM trust_evidence',
      ]) {
        assert.throws(() => sql.exec(statement), /append-only/)
      }
    } finally {
      sql.close()
    }
    check(ledger, first)
  } finally {
    ledger.close()
  }
})
