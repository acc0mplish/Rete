import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync,
} from 'node:fs'
import { join } from 'node:path'
import { fixturePath } from './command.mjs'

const profiles = ['agent', 'controller', 'full']
export const versions = Object.freeze(['0.5.7-local.1', '0.5.7-local.2', '0.5.7'])
export const dpkgVersion = version => version.replace('-', '~')
const sha256 = /^[0-9a-f]{64}$/
const maxIndexSize = 16 * 1024

export function loadInputs(profile) {
  assert.ok(profiles.includes(profile), 'invalid fixture profile')
  const expected = process.env.RETE_LINUX_BUILD_SET_SHA256
  assert.ok(typeof expected === 'string' && sha256.test(expected) && expected.length === 64)
  const indexPath = join(fixturePath, 'index.json')
  assert.ok(lstatSync(indexPath).isFile())
  const fd = openSync(indexPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let bytes
  try {
    const stat = fstatSync(fd)
    assert.ok(stat.isFile() && stat.size > 0 && stat.size <= maxIndexSize)
    bytes = readFileSync(fd)
    assert.equal(bytes.length, stat.size)
  } finally {
    closeSync(fd)
  }
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expected, 'fixture index digest')
  const index = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  assert.deepEqual(Object.keys(index).sort(), ['builds', 'schemaVersion'])
  assert.equal(index.schemaVersion, 1)
  assert.ok(Array.isArray(index.builds) && index.builds.length === profiles.length * versions.length)

  const seen = new Set()
  const inputs = new Map()
  for (const entry of index.builds) {
    assert.deepEqual(Object.keys(entry).sort(), ['profile', 'sha256', 'version'])
    assert.ok(profiles.includes(entry.profile) && versions.includes(entry.version))
    assert.ok(typeof entry.sha256 === 'string' && entry.sha256.length === 64 && sha256.test(entry.sha256))
    const name = `${entry.profile}-${entry.version}`
    assert.ok(!seen.has(name), 'duplicate fixture build')
    seen.add(name)
    const path = join(fixturePath, name)
    assert.ok(lstatSync(path).isFile(), 'fixture build must be a regular file')
    if (entry.profile === profile) inputs.set(entry.version, { path, digest: entry.sha256 })
  }
  return inputs
}

export function binaryDigest(path, requireElf = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    assert.ok(fstatSync(fd).isFile(), 'binary must be a regular file')
    const hash = createHash('sha256')
    const chunk = Buffer.allocUnsafe(128 * 1024)
    let size = readSync(fd, chunk)
    if (requireElf) {
      assert.ok(size >= 64 && chunk.subarray(0, 7).equals(
        Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])), '64-bit little-endian ELF required')
      assert.ok([2, 3].includes(chunk.readUInt16LE(16)), 'executable ELF required')
      assert.equal(chunk.readUInt16LE(18), 183, 'AArch64 ELF required')
    }
    while (size > 0) {
      hash.update(chunk.subarray(0, size))
      size = readSync(fd, chunk)
    }
    return hash.digest('hex')
  } finally {
    closeSync(fd)
  }
}
