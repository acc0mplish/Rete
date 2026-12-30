import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { requirePackageSandbox } from '../patch-package-fixture.mjs'

export const fixturePath = '/opt/rete-fixture'

export function requireProfileSandbox() {
  requirePackageSandbox()
  assert.equal(process.arch, 'arm64')
  assert.equal(process.env.RETE_RUN_PROFILE_RECOVERY, '1')

  const status = readFileSync('/proc/self/status', 'utf8')
  assert.match(status, /^NoNewPrivs:\s+1$/m)
  for (const capability of ['Inh', 'Prm', 'Eff', 'Bnd', 'Amb']) {
    assert.match(status, new RegExp(`^Cap${capability}:[\\t ]+0+$`, 'm'))
  }

  assert.equal(realpathSync(fixturePath), fixturePath)
  assert.ok(lstatSync(fixturePath).isDirectory())
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8').trimEnd().split('\n')
    .map(line => line.split(' '))
  const fixtureMounts = mounts.filter(fields =>
    fields[4] === fixturePath || fields[4].startsWith(`${fixturePath}/`))
  assert.equal(fixtureMounts.length, 1, 'fixture mount must have no nested or stacked mounts')
  assert.equal(fixtureMounts[0][4], fixturePath)
  assert.ok(fixtureMounts[0][5].split(',').includes('ro'), 'read-only fixture mount required')

  assert.equal(realpathSync('/tmp'), '/tmp')
  const tmp = lstatSync('/tmp')
  assert.ok(tmp.isDirectory())
  assert.ok((tmp.uid === 0 && (tmp.mode & 0o1000) !== 0) ||
    (tmp.uid === process.geteuid() && (tmp.mode & 0o777) === 0o700),
  'trusted sticky or private /tmp required')
}

export function run(directory, executable, args, { beforeSpawn } = {}) {
  const options = {
    cwd: directory,
    env: {
      PATH: '/usr/sbin:/usr/bin:/sbin:/bin',
      HOME: directory,
      TMPDIR: directory,
      LC_ALL: 'C',
    },
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
    killSignal: 'SIGKILL',
  }
  if (beforeSpawn) {
    const decision = beforeSpawn()
    assert.ok(decision !== false && typeof decision?.then !== 'function', 'synchronous approval required')
  }
  const result = spawnSync(executable, args, options)
  if (result.error) throw result.error
  assert.equal(result.signal, null)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}
