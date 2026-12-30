import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { mountOrganizationRecovery } from '../../server/organization-recovery.mjs'
import { headers, target } from '../../server/http.mjs'
import { createOrganizationDirectory } from '../directory.mjs'
import { createAuthenticatedOrganizationConsole } from '../oidc-console.mjs'
import { fixture } from '../oidc-fixture.mjs'

const host = '127.0.0.1'
const port = 9443
const identities = ['requester', 'reviewer', 'target']
const lifetimeMs = 180_000

function reject(res, error) {
  if (res.destroyed || res.writableEnded) return
  if (res.headersSent) return res.destroy()
  const status = Number.isInteger(error?.status) ? error.status : 500
  const code = typeof error?.code === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(error.code)
    ? error.code : 'unavailable'
  const body = JSON.stringify({ code })
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }).end(body)
}

async function certificate(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rete-recovery-browser-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const certPath = join(directory, 'certificate.pem')
  const keyPath = join(directory, 'key.pem')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=console.localhost',
    '-addext', 'subjectAltName=DNS:console.localhost,IP:127.0.0.1',
    '-keyout', keyPath, '-out', certPath,
  ], { stdio: 'ignore', timeout: 10_000 })
  const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)])
  return { cert, key }
}

function waitForStop() {
  return new Promise(resolve => {
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      process.stdin.off('end', finish)
      process.stdin.off('close', finish)
      process.off('SIGINT', finish)
      process.off('SIGTERM', finish)
      process.stdin.pause()
      resolve()
    }
    const timer = setTimeout(finish, lifetimeMs)
    process.once('SIGINT', finish)
    process.once('SIGTERM', finish)
    if (process.stdin.readableEnded) return finish()
    process.stdin.once('end', finish)
    process.stdin.once('close', finish)
    process.stdin.resume()
  })
}

test('browser-local fixture serves synthetic fresh MFA recovery logins', async t => {
  const { cert, key } = await certificate(t)
  const { options } = await fixture(t, { authorize: identities })
  const { config } = options
  const { issuer } = config.oidc
  const organizationId = config.organization.id
  const clock = Date.now
  config.members = identities.map(id => ({
    id, issuer, subject: id + '-subject', label: id, role: 'admin', sites: ['s1'],
  }))
  const accounts = config.members.map(member => ({
    ...member, organizationId, enabled: true, source: 'oidc', groups: ['group-1'],
    permissions: ['member.read', 'role.manage'],
  }))
  const directory = createOrganizationDirectory({ organizationId, accounts, clock })
  directory.syncOidc({
    organizationId, issuer, at: clock(),
    records: accounts.map(({ subject }) => ({ subject, active: true })),
  })
  const targetSubject = config.members.find(member => member.id === 'target').subject
  const recoveryProvider = {
    async send({ issuer: sentIssuer, subject }) {
      return sentIssuer === issuer && subject === targetSubject
    },
  }
  const integration = await createAuthenticatedOrganizationConsole({
    ...options, directory, clock, recoveryAudit: () => true, recoveryProvider,
  })
  assert.equal(typeof integration.handleRecovery, 'function')

  async function normalRoute(req, res, address) {
    if (req.method === 'GET' && address.path === '/') {
      res.writeHead(302, { Location: '/organization/recovery' }).end()
      return
    }
    if (await integration.handle(req, res)) return
    if (typeof integration.loginFresh === 'function' && req.method === 'GET' &&
        address.path.includes('fresh')) {
      await integration.loginFresh(req, res)
      return
    }
    if (!res.headersSent) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found')
    }
  }

  const route = mountOrganizationRecovery(integration.handleRecovery, normalRoute)
  const server = createServer({ cert, key }, (req, res) => {
    headers(res)
    const address = target(req)
    if (!address) return reject(res, { status: 400, code: 'invalid-request' })
    route(req, res, address).catch(error => reject(res, error))
  })
  let closing
  function close() {
    return closing ??= new Promise(resolve => {
      if (!server.listening) return resolve()
      server.close(() => resolve())
      server.closeAllConnections?.()
    })
  }
  t.after(close)
  server.listen(port, host)
  await once(server, 'listening')
  await new Promise(resolve => process.stdout.write('READY\n', resolve))
  try {
    await waitForStop()
  } finally {
    await close()
  }
})
