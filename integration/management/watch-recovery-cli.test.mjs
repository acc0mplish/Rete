import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, link, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('./watch-recovery.mjs', import.meta.url))
const posix = typeof process.getuid === 'function'
const operationId = 'abcdef00-0000-4000-8000-000000000001'
const expiresAt = '2026-01-01T00:01:00.000Z'
const state = { id: 'synthetic_device', generation: 3, fingerprint: 'ab'.repeat(32), sequence: 7 }
const record = {
  id: state.id, generation: state.generation, sequence: 7,
  requestId: 'abcdef00-0000-4000-8000-000000000002', operationId, attempt: 2, expiresAt,
}
const timestamp = second => `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`
const line = value => JSON.stringify(value) + '\n'
const journal = (times = [timestamp(0), timestamp(1), timestamp(2)]) =>
  times.map((recordedAt, index) =>
    line({ ...record, phase: ['starting', 'sending', 'accepted'][index], recordedAt })).join('')

async function fixture(t, stateBytes = line(state), journalBytes = journal()) {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), 'watch-recovery-cli-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  await chmod(cwd, 0o700)
  const statePath = join(cwd, 'private-state.json')
  const journalPath = statePath + '.watch-' + operationId + '.jsonl'
  for (const [path, bytes] of [[statePath, stateBytes], [journalPath, journalBytes]]) {
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
    await chmod(path, 0o600)
  }
  return { cwd, statePath, journalPath }
}

function run({ cwd, statePath }, args = [statePath, operationId]) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd, env: {}, encoding: 'utf8', timeout: 5000,
  })
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  return result
}

function assertUnavailable(result) {
  assert.ok(Number.isInteger(result.status) && result.status > 0)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, 'Watch evidence unavailable\n')
}

test('recovery CLI prints only the five evidence fields', { skip: !posix }, async t => {
  for (const [name, times, localSequence, phase, expected] of [
    ['valid accepted at the 60-second boundary', undefined, 7, 'accepted', 'recorded'],
    ['starting before local persistence', [timestamp(0)], 6, 'starting', 'checking'],
    ['sending with saved sequence', [timestamp(0), timestamp(1)], 7, 'sending', 'checking'],
    ['accepted with stale local sequence', undefined, 6, 'accepted', 'checking'],
    ['accepted at expiry', [timestamp(0), timestamp(1), expiresAt], 7, 'accepted', 'checking'],
    ['clock moves backward', [timestamp(1), timestamp(0), timestamp(2)], 7, 'accepted', 'checking'],
    ['more than 60 seconds remaining', ['2025-12-31T23:59:59.999Z', timestamp(1), timestamp(2)],
      7, 'accepted', 'checking'],
  ]) {
    await t.test(name, async subtest => {
      const files = await fixture(subtest, line({ ...state, sequence: localSequence }), journal(times))
      const result = run(files)
      assert.equal(result.status, 0)
      assert.equal(result.stderr, '')
      assert.match(result.stdout, /^[^\r\n]+\n(?![\s\S])/)
      assert.deepEqual(JSON.parse(result.stdout), {
        phase, attempt: 2, sequence: 7, localSequence, state: expected,
      })
    })
  }
})

test('recovery CLI rejects invalid arguments without exposing details', { skip: !posix }, async t => {
  const files = await fixture(t)
  for (const args of [
    [], [files.statePath], [files.statePath, operationId, 'unexpected'],
    ['private-state.json', operationId], [files.statePath, operationId.toUpperCase()],
    [files.statePath, operationId.replace('-4000-', '-5000-')],
  ]) {
    assertUnavailable(run(files, args))
  }
})

test('recovery CLI rejects unsafe evidence files', { skip: !posix }, async t => {
  for (const key of ['statePath', 'journalPath']) {
    for (const kind of ['missing', 'symlink', 'hard link', 'permissions', 'empty', 'oversized']) {
      await t.test(`${key}: ${kind}`, async subtest => {
        const files = await fixture(subtest)
        const path = files[key]
        const sibling = join(files.cwd, 'alternate-evidence')
        if (kind === 'missing') await rm(path)
        if (kind === 'symlink') {
          await writeFile(sibling, key === 'statePath' ? line(state) : journal(), { mode: 0o600 })
          await chmod(sibling, 0o600)
          await rm(path)
          await symlink(sibling, path)
        }
        if (kind === 'hard link') await link(path, sibling)
        if (kind === 'permissions') await chmod(path, 0o640)
        if (kind === 'empty') await writeFile(path, '')
        if (kind === 'oversized') await writeFile(path, 'x'.repeat(4097))
        assertUnavailable(run(files))
      })
    }
  }
  await t.test('group-writable parent directory', async subtest => {
    const files = await fixture(subtest)
    await chmod(files.cwd, 0o720)
    assertUnavailable(run(files))
  })
})

test('recovery CLI rejects evidence outside the writer byte format', { skip: !posix }, async t => {
  for (const [name, stateBytes, journalBytes] of [
    ['state missing final LF', line(state).slice(0, -1)],
    ['state has duplicate key', line(state).replace('"sequence":7', '"sequence":7,"sequence":7')],
    ['state has extra whitespace', ' ' + line(state)],
    ['journal missing final LF', undefined, journal().slice(0, -1)],
    ['journal truncated JSON', undefined, journal().slice(0, -12)],
    ['journal has duplicate key', undefined, journal().replace('"attempt":2', '"attempt":2,"attempt":2')],
    ['journal has extra whitespace', undefined, ' ' + journal()],
  ]) {
    await t.test(name, async subtest => {
      assertUnavailable(run(await fixture(subtest, stateBytes, journalBytes)))
    })
  }
})
