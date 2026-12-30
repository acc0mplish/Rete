import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const packageName = 'fixture-patch-marker'
const payload = join('usr/share', packageName, 'version.txt')
const versions = ['1', '2']
const content = version => `${packageName} ${version}\n`

export function requirePackageSandbox() {
  assert.equal(process.env.RETE_RUN_LOCAL_PACKAGE_FIXTURE, '1')
  assert.equal(process.platform, 'linux')
  assert.ok(existsSync('/.dockerenv'), 'Docker container required')
  assert.ok(process.getuid() > 0 && process.geteuid() > 0, 'nonroot required')
  const interfaces = readFileSync('/proc/net/dev', 'utf8').trimEnd().split('\n').slice(2)
  assert.deepEqual(interfaces.map(line => line.split(':')[0].trim()), ['lo'],
    'coordinator must disable container networking')
}

export function createPackageFixture(t) {
  requirePackageSandbox()
  const dir = mkdtempSync(`/tmp/${packageName}-`)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', HOME: dir, TMPDIR: dir, LC_ALL: 'C' }

  function command(file, args) {
    const result = spawnSync(file, args, { cwd: dir, env, encoding: 'utf8', timeout: 30_000 })
    if (result.error) throw result.error
    assert.equal(result.signal, null)
    return result
  }

  function success(result) {
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }

  const archives = new Map()
  for (const version of versions) {
    const tree = join(dir, `build-${version}`)
    const archive = join(dir, `${packageName}-${version}.deb`)
    const metadata = join(tree, 'DEBIAN')
    mkdirSync(tree, { mode: 0o700 })
    mkdirSync(metadata)
    chmodSync(metadata, 0o755)
    mkdirSync(join(tree, 'usr/share', packageName), { recursive: true })
    writeFileSync(join(metadata, 'control'), [
      `Package: ${packageName}`, `Version: ${version}`, 'Architecture: all',
      'Maintainer: Synthetic Fixture <fixture@example.invalid>', 'Description: Synthetic patch test marker', '',
    ].join('\n'))
    writeFileSync(join(tree, payload), content(version))
    success(command('/usr/bin/dpkg-deb', ['--build', tree, archive]))
    archives.set(version, archive)
  }

  function installation() {
    const root = mkdtempSync(join(dir, 'root-'))
    const admindir = join(root, 'var/lib/dpkg')
    mkdirSync(admindir, { recursive: true })
    writeFileSync(join(admindir, 'status'), '')
    const install = archive => command('/usr/bin/dpkg', [
      `--root=${root}`, `--admindir=${admindir}`, `--log=${join(root, 'dpkg.log')}`,
      '--force-not-root', '--no-triggers', '--install', archive,
    ])

    function read() {
      const row = success(command('/usr/bin/dpkg-query', [
        `--admindir=${admindir}`, '--showformat=${Status}\t${Version}\n', '--show', packageName,
      ]))
      const [status, version] = row.trimEnd().split('\t')
      assert.equal(status, 'install ok installed')
      assert.ok(archives.has(version))
      assert.equal(readFileSync(join(root, payload), 'utf8'), content(version))
      return version
    }

    success(install(archives.get('1')))
    assert.equal(read(), '1')
    return {
      read,
      apply() {
        success(install(archives.get('2')))
        return true
      },
      failApply() {
        const result = install(join(dir, 'missing-fixture.deb'))
        assert.equal(result.status, 2, result.stderr)
        assert.match(result.stderr, /missing-fixture\.deb/)
        assert.equal(read(), '1')
        return false
      },
    }
  }

  return { dir, installation }
}
