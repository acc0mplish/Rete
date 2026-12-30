import assert from 'node:assert/strict'
import {
  closeSync, constants, cpSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readSync, realpathSync, rmSync, writeFileSync, writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { run } from './command.mjs'
import { binaryDigest, dpkgVersion, versions } from './inputs.mjs'

export const payload = 'usr/bin/rete-profile-fixture'
const admindir = 'var/lib/dpkg'

export function createInstallation(directory, profile, packageName, archives, matchArchive) {
  let activeRoot
  let count = 0
  let installing = false

  function binaryPath(root) {
    const path = join(root, payload)
    assert.equal(realpathSync(path), path, 'unsafe installed binary path')
    const stat = lstatSync(path)
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.uid === process.geteuid())
    assert.equal(stat.mode & 0o7777, 0o755)
    return path
  }

  function installedVersion(root) {
    const row = run(root, '/usr/bin/dpkg-query', [
      `--admindir=${join(root, admindir)}`, '--show',
      '--showformat=${Status}\\t${Architecture}\\t${Version}\\n', packageName,
    ])
    const version = versions.find(candidate =>
      row === `install ok installed\tarm64\t${dpkgVersion(candidate)}\n`)
    assert.ok(version, 'unexpected installed package status, architecture or version')
    return version
  }

  function verifiedBinary(root, version) {
    const path = binaryPath(root)
    return binaryDigest(path) === archives.get(version).digest ? path : null
  }

  function readDesktopBuild(root, version) {
    const path = verifiedBinary(root, version)
    if (path === null) return null
    let build
    try {
      build = JSON.parse(run(root, path, ['--print-desktop-build']))
    } catch {
      throw new Error('could not read installed desktop build')
    }
    assert.ok(isDeepStrictEqual(build, {
      profile, version, os: 'linux', schemaVersion: 1,
      microphoneExcluded: false, terminalExcluded: false,
    }), 'unexpected installed desktop build')
    return build
  }

  function inspectRoot(root) {
    const version = installedVersion(root)
    return { profile, version, healthy: readDesktopBuild(root, version) !== null }
  }

  function installVersion({ version, snapshot }, authorizeBeforeInstall) {
    const root = mkdtempSync(join(directory, 'root-'))
    try {
      if (activeRoot) {
        assert.equal(inspectRoot(activeRoot).healthy, false, 'already healthy')
        cpSync(activeRoot, root, { recursive: true })
      } else {
        const database = join(root, admindir)
        mkdirSync(database, { recursive: true })
        writeFileSync(join(database, 'status'), '')
      }
      const archive = join(root, 'install.deb')
      writeFileSync(archive, snapshot, { flag: 'wx', mode: 0o400 })
      run(root, '/usr/bin/dpkg', [
        `--root=${root}`, `--admindir=${join(root, admindir)}`,
        `--log=${join(root, 'dpkg.log')}`, '--force-not-root', '--no-triggers',
        '--install', archive,
      ], { beforeSpawn: authorizeBeforeInstall })
      rmSync(archive)
      assert.deepEqual(inspectRoot(root), { profile, version, healthy: true })
    } catch (error) {
      rmSync(root, { recursive: true, force: true })
      throw error
    }
    activeRoot = root
  }

  function damage() {
    assert.ok(activeRoot && !installing, 'no idle installation')
    const fd = openSync(binaryPath(activeRoot), constants.O_RDWR | constants.O_NOFOLLOW)
    try {
      const byte = Buffer.alloc(1)
      assert.equal(readSync(fd, byte, 0, 1, 0), 1)
      // Repeated damage keeps the ELF magic invalid.
      byte[0] ^= byte[0] === 0x7f ? 1 : 2
      assert.equal(writeSync(fd, byte, 0, 1, 0), 1)
    } finally {
      closeSync(fd)
    }
  }

  return {
    install(bytes, authorizeBeforeInstall) {
      assert.equal(typeof authorizeBeforeInstall, 'function')
      assert.ok(!installing, 'installation in progress')
      installing = true
      try {
        installVersion(matchArchive(bytes), authorizeBeforeInstall)
        count += 1
      } finally {
        installing = false
      }
    },
    inspect() {
      assert.ok(activeRoot, 'empty installation')
      return inspectRoot(activeRoot)
    },
    desktopBuild() {
      const root = activeRoot
      if (!root || installing) return null
      const version = installedVersion(root)
      const build = readDesktopBuild(root, version)
      if (build === null || installedVersion(root) !== version ||
          verifiedBinary(root, version) === null) return null
      return Object.freeze(build)
    },
    damage,
    installCount: () => count,
  }
}
