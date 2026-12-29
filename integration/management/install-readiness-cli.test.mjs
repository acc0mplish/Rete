import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('./install-readiness-cli.mjs', import.meta.url))
function run(phase, input, extra = []) {
  const child = spawnSync(process.execPath, [cli, phase, ...extra], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8', timeout: 20000,
  })
  assert.ifError(child.error)
  assert.equal(child.stderr, '')
  return { exit: child.status, output: JSON.parse(child.stdout), stdout: child.stdout }
}

test('direct before invocation uses a real directory and leaves it unchanged', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'readiness-fixture-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const os = { darwin: 'macos', win32: 'windows', linux: 'linux' }[process.platform]
  const input = { os, arch: process.arch, directory, requiredMiB: 1 }
  const good = run('before', input)
  assert.equal(good.exit, 0, good.stdout)
  assert.equal(good.output.status, 'ready')
  assert.deepEqual(await readdir(directory), [])

  const file = join(directory, 'fixture-file')
  await writeFile(file, 'fixture')
  for (const candidate of [file, join(directory, 'missing'), 'relative']) {
    const bad = run('before', { ...input, directory: candidate })
    assert.equal(bad.exit, 1)
    assert.equal(bad.output.reasons[0].code, 'verify-directory')
    assert.equal(bad.stdout.includes(directory), false)
  }
  const arch = process.arch === 'x64' ? 'arm64' : 'x64'
  assert.equal(run('before', { ...input, arch }).output.reasons[0].code, 'verify-platform')
  assert.equal(run('before', { ...input, requiredMiB: '1' }).exit, 2)
  assert.equal(run('before', { ...input, extra: 'secret-marker' }).exit, 2)
  assert.deepEqual(await readdir(directory), ['fixture-file'])
})

function afterInput() {
  const scopeRevision = 'demo'
  const targets = ['fixture-a', 'fixture-b', 'fixture-c'].map(id => ({
    id, os: 'linux', generation: 3, requiredMiB: 1,
  }))
  const items = targets.map(({ requiredMiB, ...target }) => ({
    ...target, status: 'enough', preflight: {
      requiredMiB, space: 'enough', arch: 'arm64', session: 'wayland',
      capture: 'available', input: 'available', receivedAt: new Date().toISOString(),
    },
  }))
  items[0].optionalDriver = 'missing'
  items[1].preflight.capture = 'approval-required'
  items[1].optionalDriver = 'present'
  return { scopeRevision, targets, snapshot: { scopeRevision, items } }
}

test('direct after invocation isolates blocked, malformed and out-of-scope reports', () => {
  const input = afterInput()
  input.snapshot.items[2].optionalDriver = 'secret-marker'
  input.snapshot.items.push({ id: 'hidden-id', secret: 'secret-marker' })
  const mixed = run('after', input)
  assert.equal(mixed.exit, 1)
  assert.deepEqual(mixed.output.items.map(item => [item.target, item.basicConnection, item.optionalDriver]), [
    [1, 'ready', 'missing'], [2, 'unknown', 'present'], [3, 'unknown', 'unknown'],
  ])
  assert.doesNotMatch(mixed.stdout, /fixture-|hidden-id|secret-marker/)
  assert.equal(mixed.output.items[1].reasons[0].code, 'verify-linux-session')
  assert.equal(mixed.output.items[2].reasons.at(-1).code, 'refresh-preflight-report')
  input.snapshot.items[1].preflight.capture = 'available'
  delete input.snapshot.items[2].optionalDriver
  assert.equal(run('after', input).exit, 0)
})

test('direct invocation rejects stale binding, malformed input, and phase mixing', () => {
  for (const change of [
    input => { input.snapshot.scopeRevision = 'different' },
    input => { input.snapshot.items[0].generation += 1 },
    input => { input.snapshot.items.shift() },
    input => { input.snapshot.items.push(input.snapshot.items[0]) },
  ]) {
    const input = afterInput()
    change(input)
    const result = run('after', input)
    assert.equal(result.exit, 1)
    assert.equal(result.output.status, 'stale')
    assert.equal(Object.hasOwn(result.output, 'items'), false)
  }
  const expired = afterInput()
  expired.snapshot.items[0].preflight.receivedAt = '2000-01-01T00:00:00.000Z'
  assert.equal(run('after', expired).output.items[0].basicConnection, 'unknown')
  for (const [phase, input, extra] of [
    ['after', '{broken secret-marker'],
    ['after', '{"scopeRevision":"first","scope\\u0052evision":"second","targets":[],"snapshot":{}}'],
    ['after', ' '.repeat(66000)],
    ['after', { ...afterInput(), directory: 'secret-marker' }],
    ['after', { ...afterInput(), scopeRevision: '' }],
    ['before', afterInput()],
    ['before', {}, ['secret-marker']],
    ['update', {}],
  ]) {
    const result = run(phase, input, extra)
    assert.equal(result.exit, 2)
    assert.equal(result.output.status, 'invalid')
    assert.doesNotMatch(result.stdout, /secret-marker/)
  }
})
