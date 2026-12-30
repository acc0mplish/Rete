import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, normalize } from 'node:path'

const sources = [
  ['/', 'index.html', 'text/html', 64 * 1024],
  ['/fixture.js', 'fixture.js', 'text/javascript', 8 * 1024 * 1024],
  ['/fixture.css', 'fixture.css', 'text/css', 2 * 1024 * 1024],
]

function privateMode(metadata, mode) {
  return metadata.uid === process.getuid() && (metadata.mode & 0o7777) === mode
}

async function readAsset(path, limit) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await file.stat()
    if (!before.isFile() || !privateMode(before, 0o600) || before.nlink !== 1 ||
        before.size === 0 || before.size > limit) throw new Error('Invalid fixture asset')

    const body = Buffer.alloc(before.size + 1)
    let length = 0
    while (length < body.length) {
      const { bytesRead } = await file.read(body, length, body.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    const after = await file.stat()
    if (length !== before.size || after.size !== before.size || after.ctimeMs !== before.ctimeMs ||
        !privateMode(after, 0o600) || after.nlink !== 1) throw new Error('Fixture asset changed')
    return body.subarray(0, length)
  } finally {
    await file.close()
  }
}

export async function loadAssets(directory) {
  if (!isAbsolute(directory)) throw new Error('Fixture asset directory must be absolute')
  const root = normalize(directory).replace(/\/+$/, '') || '/'
  const before = await lstat(root)
  if (!before.isDirectory() || !privateMode(before, 0o700)) {
    throw new Error('Invalid fixture asset directory')
  }

  const assets = new Map()
  for (const [url, name, type, limit] of sources) {
    assets.set(url, { type: type + '; charset=utf-8', body: await readAsset(join(root, name), limit) })
  }
  const after = await lstat(root)
  if (!after.isDirectory() || !privateMode(after, 0o700) ||
      before.dev !== after.dev || before.ino !== after.ino || before.ctimeMs !== after.ctimeMs) {
    throw new Error('Fixture asset directory changed')
  }
  return assets
}

export async function createTlsMaterial(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rete-team-https-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const certPath = join(directory, 'certificate.pem')
  const keyPath = join(directory, 'key.pem')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', keyPath, '-out', certPath,
  ], { stdio: 'ignore', timeout: 10_000 })

  const cert = await readFile(certPath)
  const key = await readFile(keyPath)
  const spki = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })
  const pin = createHash('sha256').update(spki).digest('base64')
  return { cert, key, pin }
}
