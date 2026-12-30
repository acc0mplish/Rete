import { spawn } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { performance } from 'node:perf_hooks'
import { assertLdapLab } from './guard.mjs'
import { parseDirectory } from './parser.mjs'

const executable = '/usr/bin/ldapsearch'
const systemConfig = '/etc/ldap/ldap.conf'
const maxBytes = 32 * 1024
const deadlineMs = 5000
const args = [
  '-x', '-LLL', '-o', 'ldif-wrap=no', '-o', 'nettimeout=2', '-l', '2', '-z', '100',
  '-H', 'ldaps://127.0.0.1:1636', '-b', 'ou=people,dc=rete,dc=test', '-s', 'one',
  '(objectClass=inetOrgPerson)', 'uid', 'employeeNumber', 'employeeType', 'businessCategory',
]

function failed() {
  return new Error('LDAP fixture query failed')
}

function checkInputs(caFile) {
  const home = dirname(caFile)
  try {
    const root = lstatSync('/tmp', { bigint: true })
    const directory = lstatSync(home, { bigint: true })
    const cert = lstatSync(caFile, { bigint: true })
    if (!root.isDirectory() || root.dev !== directory.dev || cert.dev !== directory.dev ||
        !directory.isDirectory() || directory.uid !== 1000n ||
        (directory.mode & 0o7777n) !== 0o700n || !cert.isFile() || cert.uid !== 1000n ||
        cert.nlink !== 1n || (cert.mode & 0o7777n) !== 0o600n ||
        cert.size === 0n || cert.size > BigInt(maxBytes) ||
        realpathSync(home) !== home || realpathSync(caFile) !== caFile) throw failed()
    for (const name of ['ldaprc', '.ldaprc']) {
      if (lstatSync(`${home}/${name}`, { throwIfNoEntry: false })) throw failed()
    }
    return [directory, cert].flatMap(stat => [stat.dev, stat.ino, stat.ctimeNs]).join(':')
  } catch {
    throw failed()
  }
}

function checkClient() {
  try {
    const binary = lstatSync(executable)
    if (realpathSync(executable) !== executable || !binary.isFile() || binary.uid !== 0 ||
        (binary.mode & 0o7022) !== 0 || (binary.mode & 0o111) === 0) throw failed()
    const config = lstatSync(systemConfig, { throwIfNoEntry: false })
    if (!config) return
    if (!config.isFile() || config.uid !== 0 || (config.mode & 0o022) !== 0 ||
        config.size > maxBytes || realpathSync(systemConfig) !== systemConfig) throw failed()
    for (const line of readFileSync(systemConfig, 'utf8').split('\n')) {
      const setting = line.trim()
      if (setting && !setting.startsWith('#') &&
          !/^TLS_CACERT[ \t]+\/etc\/ssl\/certs\/ca-certificates\.crt$/.test(setting)) {
        throw failed()
      }
    }
  } catch {
    throw failed()
  }
}

function query(caFile, signal, deadline) {
  const remaining = deadline - performance.now()
  if (remaining <= 0) throw failed()
  return new Promise((resolve, reject) => {
    const home = dirname(caFile)
    const child = spawn(executable, args, {
      cwd: home,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        HOME: home, LC_ALL: 'C', LANG: 'C', LDAPTLS_CACERT: caFile,
        LDAPTLS_REQCERT: 'demand', LDAPTLS_REQSAN: 'demand',
      },
    })
    const chunks = []
    let size = 0
    let didFail = false
    function stop() {
      if (didFail) return
      didFail = true
      child.kill('SIGKILL')
    }
    const timer = setTimeout(stop, Math.ceil(remaining))
    child.on('error', stop)
    child.stdout.on('error', stop)
    child.stderr.on('error', stop)
    child.stdout.on('data', chunk => {
      if (didFail) return
      size += chunk.length
      if (size > maxBytes) stop()
      else chunks.push(chunk)
    })
    child.stderr.on('data', stop)
    child.once('close', (code, exitSignal) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      if (signal?.aborted) reject(signal.reason)
      else if (didFail || code !== 0 || exitSignal || performance.now() >= deadline ||
          !child.stdout.readableEnded || !child.stderr.readableEnded) reject(failed())
      else resolve(Buffer.concat(chunks, size))
    })
    signal?.addEventListener('abort', stop, { once: true })
    if (signal?.aborted) stop()
  })
}

export function createLdapProvider({ organizationId, issuer, clock, caFile }) {
  return Object.freeze({
    source: 'ldap',
    issuer,
    async read(signal) {
      signal?.throwIfAborted()
      assertLdapLab()
      const deadline = performance.now() + deadlineMs
      const at = clock()
      if (typeof caFile !== 'string' ||
          !/^\/tmp\/rete-ldap-[a-zA-Z0-9]{6}\/(?:cert|wrong)\.pem$(?![\s\S])/.test(caFile)) {
        throw failed()
      }
      checkClient()
      const metadata = checkInputs(caFile)
      signal?.throwIfAborted()
      const bytes = await query(caFile, signal, deadline)
      signal?.throwIfAborted()
      if (checkInputs(caFile) !== metadata) throw failed()
      const entries = parseDirectory(bytes)
      if (performance.now() >= deadline) throw failed()
      return { organizationId, issuer, at, entries }
    },
  })
}
