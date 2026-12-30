import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmodSync, closeSync, constants, copyFileSync, fstatSync, mkdirSync, mkdtempSync,
  openSync, readSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { requireProfileSandbox, run } from './command.mjs'
import { binaryDigest, dpkgVersion, loadInputs } from './inputs.mjs'
import { createInstallation, payload } from './installation.mjs'
import { initialInstallation } from './authority.mjs'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')

function captureArchive(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.uid === process.geteuid())
    assert.ok(stat.size > 8 && stat.size <= 256 * 1024 * 1024, 'invalid fixture archive size')
    rmSync(path)
    const bytes = Buffer.allocUnsafeSlow(stat.size)
    for (let offset = 0; offset < bytes.length;) {
      const size = readSync(fd, bytes, offset, bytes.length - offset)
      assert.ok(size > 0, 'truncated fixture archive')
      offset += size
    }
    assert.equal(readSync(fd, Buffer.alloc(1)), 0, 'fixture archive grew')
    assert.equal(bytes.toString('latin1', 0, 8), '!<arch>\n')
    return bytes
  } finally {
    closeSync(fd)
  }
}

export function createProfilePackages(t, profile) {
  requireProfileSandbox()
  assert.equal(typeof t?.after, 'function')
  const inputs = loadInputs(profile)
  const directory = mkdtempSync('/tmp/rete-profile-recovery-')
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const packageName = `rete-profile-fixture-${profile}`
  const archives = new Map()

  for (const [version, input] of inputs) {
    const tree = join(directory, `build-${version}`)
    const binary = join(tree, payload)
    const metadata = join(tree, 'DEBIAN')
    mkdirSync(dirname(binary), { recursive: true })
    mkdirSync(metadata)
    try {
      for (const folder of [tree, join(tree, 'usr'), dirname(binary), metadata]) {
        chmodSync(folder, 0o755)
      }
      copyFileSync(input.path, binary)
      assert.equal(binaryDigest(binary, true), input.digest, 'fixture ELF digest mismatch')
      chmodSync(binary, 0o755)
      writeFileSync(join(metadata, 'control'), [
        `Package: ${packageName}`, `Version: ${dpkgVersion(version)}`, 'Architecture: arm64',
        'Maintainer: Local Fixture <fixture@example.invalid>', 'Description: Local profile recovery fixture', '',
      ].join('\n'), { mode: 0o644 })
      const output = join(directory, `${version}.deb`)
      run(directory, '/usr/bin/dpkg-deb', [
        '-Zgzip', '-z1', '--build', '--root-owner-group', tree, output,
      ])
      const bytes = captureArchive(output)
      archives.set(version, { bytes, sha256: digest(bytes), digest: input.digest })
    } finally {
      rmSync(tree, { recursive: true, force: true })
    }
  }

  function matchArchive(bytes) {
    assert.ok(Buffer.isBuffer(bytes), 'archive must be a Buffer')
    let snapshot
    for (const [version, approved] of archives) {
      if (bytes.length !== approved.bytes.length) continue
      snapshot ??= Buffer.from(bytes)
      if (approved.bytes.equals(snapshot) && digest(snapshot) === approved.sha256) {
        return { version, snapshot }
      }
    }
    throw new Error('unknown fixture archive')
  }

  return {
    archive(version) {
      assert.ok(archives.has(version), 'unknown fixture version')
      return Buffer.from(archives.get(version).bytes)
    },
    installation: () => initialInstallation(
      createInstallation(directory, profile, packageName, archives, matchArchive),
      archives.get('0.5.7-local.2').bytes,
    ),
  }
}
