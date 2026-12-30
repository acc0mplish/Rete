import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { recoveryMarker, recoveryPackageName } from '../registry/update-recovery.mjs'
import { requirePackageSandbox } from './patch-package-fixture.mjs'

export function createRecoveryPackageFixture(t) {
  requirePackageSandbox()
  const directory = mkdtempSync('/tmp/rete-update-recovery-package-')
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const env = {
    PATH: '/usr/sbin:/usr/bin:/sbin:/bin', HOME: directory, TMPDIR: directory, LC_ALL: 'C',
  }
  const markerPath = join('usr/share', recoveryPackageName, 'version.txt')

  function run(file, args) {
    const result = spawnSync(file, args, { cwd: directory, env, encoding: 'utf8', timeout: 30_000 })
    if (result.error) throw result.error
    assert.equal(result.signal, null)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }

  const archives = new Map()
  for (const version of ['1', '2', '3']) {
    const tree = join(directory, `build-${version}`)
    const metadata = join(tree, 'DEBIAN')
    const archive = join(directory, `marker-${version}.deb`)
    mkdirSync(tree, { mode: 0o700 })
    mkdirSync(metadata)
    chmodSync(metadata, 0o755)
    mkdirSync(join(tree, 'usr/share', recoveryPackageName), { recursive: true })
    writeFileSync(join(metadata, 'control'), [
      `Package: ${recoveryPackageName}`, `Version: ${version}`, 'Architecture: all',
      'Maintainer: Synthetic Fixture <fixture@example.invalid>', 'Description: Synthetic recovery marker', '',
    ].join('\n'))
    writeFileSync(join(tree, markerPath), recoveryMarker(version))
    run('/usr/bin/dpkg-deb', ['--build', tree, archive])
    archives.set(version, archive)
  }

  function installation() {
    const root = mkdtempSync(join(directory, 'root-'))
    const admindir = join(root, 'var/lib/dpkg')
    mkdirSync(admindir, { recursive: true })
    writeFileSync(join(admindir, 'status'), '')
    function install(version) {
      assert.ok(archives.has(version))
      run('/usr/bin/dpkg', [
        `--root=${root}`, `--admindir=${admindir}`, `--log=${join(root, 'dpkg.log')}`,
        '--force-not-root', '--no-triggers', '--install', archives.get(version),
      ])
    }
    function read() {
      const row = run('/usr/bin/dpkg-query', [
        `--admindir=${admindir}`, '--showformat=${Status}\t${Version}\n', '--show', recoveryPackageName,
      ])
      const [status, version] = row.trimEnd().split('\t')
      assert.equal(status, 'install ok installed')
      assert.ok(archives.has(version))
      const marker = readFileSync(join(root, markerPath), 'utf8')
      assert.equal(marker, recoveryMarker(version))
      return { version, marker }
    }
    install('2')
    return {
      read,
      recover(handoff) {
        assert.equal(handoff.channel, 'package')
        assert.equal(handoff.packageName, recoveryPackageName)
        assert.equal(read().version, handoff.installedVersion)
        assert.ok((handoff.direction === 'rollback' && handoff.allowDowngrade === true && handoff.version === '1') ||
          (handoff.direction === 'rollforward' && handoff.allowDowngrade === false && handoff.version === '3'))
        install(handoff.version)
        return read()
      },
    }
  }

  return { installation }
}
