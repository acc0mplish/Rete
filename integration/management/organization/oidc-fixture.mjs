import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { createRegistry } from '../registry.mjs'
import { createOrganizationDirectory } from './directory.mjs'

export const origin = 'https://console.localhost:9443'
const clientId = 'synthetic-console'
const clientSecret = 'synthetic-secret'
const redirectUri = origin + '/auth/callback'
const syntheticLogins = ['requester', 'reviewer', 'target']
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')

function validAuthorizeSequence(value) {
  assert.ok(Array.isArray(value) && value.length === syntheticLogins.length &&
    value.every((id, index) => syntheticLogins.includes(id) && value.indexOf(id) === index),
  'authorize must name requester, reviewer and target once each')
  return Object.freeze([...value])
}

function validClientBasic(headers) {
  if (headers?.length !== 1) return false
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/.exec(headers[0])
  if (!match) return false
  const credentials = Buffer.from(match[1], 'base64')
  if (credentials.toString('base64') !== match[1]) return false
  const parts = credentials.toString('latin1').split(':')
  if (parts.length !== 2 || parts.some(part => !/^[\x21-\x7e]+$/.test(part))) return false
  try {
    const [id, secret] = parts.map(part => decodeURIComponent(part.replace(/\+/g, ' ')))
    return id === clientId && secret === clientSecret
  } catch {
    return false
  }
}

async function authority(t, sequence) {
  const temp = await mkdtemp(join(tmpdir(), 'rete-oidc-console-'))
  const originalCAs = getCACertificates('default')
  let server
  t.after(async () => {
    try {
      if (server?.listening) {
        const closed = new Promise((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve())
        })
        server.closeAllConnections()
        await closed
      }
    } finally {
      setDefaultCACertificates(originalCAs)
      await rm(temp, { recursive: true, force: true })
    }
  })
  const ca = join(temp, 'authority.pem')
  const key = join(temp, 'authority-key.pem')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
    '-keyout', key, '-out', ca,
  ], { stdio: 'ignore' })

  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'synthetic', alg: 'RS256' }
  const codes = new Map()
  const authorizeQueue = sequence ? [...sequence] : null
  let codeSequence = 0
  let issuer
  function authorize(req, res) {
    const url = new URL(req.url, 'https://localhost')
    const one = name => url.searchParams.getAll(name).length === 1 ? url.searchParams.get(name) : null
    const state = one('state')
    const nonce = one('nonce')
    const challenge = one('code_challenge')
    const scope = one('scope')
    const valid = url.pathname === '/authorize' &&
      one('response_type') === 'code' && one('client_id') === clientId &&
      one('redirect_uri') === redirectUri && one('code_challenge_method') === 'S256' &&
      typeof state === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(state) &&
      typeof nonce === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(nonce) &&
      typeof challenge === 'string' && /^[A-Za-z0-9_-]{43}$/.test(challenge) &&
      typeof scope === 'string' && scope.split(' ').includes('openid')
    if (!authorizeQueue || !valid || authorizeQueue.length === 0) {
      return res.writeHead(400, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: 'invalid_request' }))
    }
    const code = `synthetic-code-${++codeSequence}`
    codes.set(code, {
      subject: authorizeQueue.shift() + '-subject', amr: ['pwd', 'mfa'], nonce, challenge,
      authTime: Math.floor(Date.now() / 1000),
    })
    const location = redirectUri + '?' + new URLSearchParams({ code, state })
    res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' }).end()
  }
  server = createServer({ cert: await readFile(ca), key: await readFile(key) }, async (req, res) => {
    const reply = (status, body) => res.writeHead(status, {
      'Content-Type': 'application/json',
    }).end(JSON.stringify(body))
    if (authorizeQueue && req.method === 'GET' &&
        (req.url === '/authorize' || req.url?.startsWith('/authorize?'))) {
      return authorize(req, res)
    }
    if (req.url === '/.well-known/openid-configuration') {
      return reply(200, {
        issuer,
        authorization_endpoint: issuer + '/authorize',
        token_endpoint: issuer + '/token',
        jwks_uri: issuer + '/jwks',
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic'],
      })
    }
    if (req.method === 'GET' && req.url === '/jwks') return reply(200, { keys: [jwk] })
    if (req.method !== 'POST' || req.url !== '/token') return reply(404, {})

    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const form = new URLSearchParams(Buffer.concat(chunks).toString())
    const code = form.get('code')
    const grant = codes.get(code)
    codes.delete(code)
    const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')
    if (!grant || !validClientBasic(req.headersDistinct.authorization) || form.has('client_secret') ||
        form.get('grant_type') !== 'authorization_code' ||
        form.get('redirect_uri') !== redirectUri || challenge !== grant.challenge) {
      return reply(400, { error: 'invalid_grant' })
    }

    const now = Math.floor(Date.now() / 1000)
    const input = encode({ alg: 'RS256', kid: jwk.kid }) + '.' + encode({
      iss: issuer, sub: grant.subject, aud: clientId,
      iat: now, exp: now + 120, nonce: grant.nonce, amr: grant.amr,
      ...(grant.authTime !== undefined && { auth_time: grant.authTime }),
    })
    const signature = sign('sha256', Buffer.from(input), privateKey).toString('base64url')
    reply(200, { access_token: 'synthetic-access-token', token_type: 'Bearer', id_token: input + '.' + signature })
    grant.tokenIssued = true
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  issuer = `https://localhost:${server.address().port}`

  async function login(handle, subject, amr, query = {}, authTime) {
    const start = await request(handle, incoming('GET', '/auth/login'))
    assert.equal(start.status, 302)
    const authorization = new URL(start.headers.location)
    assert.equal(authorization.href.split('?')[0], issuer + '/authorize')
    const params = authorization.searchParams
    assert.equal(params.get('response_type'), 'code')
    assert.equal(params.get('code_challenge_method'), 'S256')
    assert.equal(params.get('redirect_uri'), redirectUri)
    const browser = cookiePair(start.headers['set-cookie'], '__Host-rete-flow')
    const code = `synthetic-code-${++codeSequence}`
    const grant = {
      subject, amr, nonce: params.get('nonce'), challenge: params.get('code_challenge'),
      ...(authTime !== undefined && { authTime }),
    }
    codes.set(code, grant)
    const callback = '/auth/callback?' + new URLSearchParams({ ...query, state: params.get('state'), code })
    const response = await request(handle, incoming('GET', callback, { cookie: browser }))
    return { ...response, tokenIssued: grant.tokenIssued === true }
  }

  return { oidc: { issuer, ca, clientId, clientSecret, requireAdminMfa: true }, login }
}

export function cookiePair(header, name) {
  const pair = [header].flat().find(value => value?.startsWith(name + '='))?.split('; ')[0]
  assert.match(pair ?? '', new RegExp(`^${name}=[A-Za-z0-9_-]{43}$`))
  return pair
}

export function incoming(method, url, headers = {}) {
  return {
    method, url, headers, socket: { encrypted: true },
    headersDistinct: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, [value]])),
    rawHeaders: Object.entries(headers).flat(),
  }
}

export async function request(handle, req) {
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value },
    writeHead(status, headers = {}) {
      this.status = status
      this.headersSent = true
      for (const [name, value] of Object.entries(headers)) this.setHeader(name, value)
      return this
    },
    end() {},
  }
  assert.equal(await handle(req, response), true)
  return response
}

export async function fixture(t, { directoryAdmin = {}, configuredAdmin = {}, authorize } = {}) {
  const sequence = authorize === undefined ? null : validAuthorizeSequence(authorize)
  const { oidc, login } = await authority(t, sequence)
  const organization = { id: 'synthetic-org', label: 'Synthetic organization' }
  const sites = [{ id: 's1', label: 'Inside' }, { id: 's2', label: 'Outside' }]
  const makeMember = (id, role, site) => ({
    id, subject: id + '-subject', label: id, role, sites: [site], issuer: oidc.issuer,
  })
  const admin = makeMember('admin', 'admin', 's1')
  const members = [{ ...admin, ...configuredAdmin },
    makeMember('viewer', 'viewer', 's1'), makeMember('hidden', 'viewer', 's2')]
  const config = { origin, oidc, organization, sites, members, devices: [], db: ':memory:' }
  const registry = createRegistry(config)
  t.after(() => registry.close())
  let now = 1_800_000_000_000
  const clock = () => now
  const accounts = [{ ...admin, ...directoryAdmin }, ...members.slice(1)].map(member => ({
    organizationId: organization.id, enabled: true, source: 'oidc',
    permissions: member.role === 'admin' ? ['member.read', 'device.read'] : ['device.read'],
    groups: ['group-1'], ...member,
  }))
  const directory = createOrganizationDirectory({ organizationId: organization.id, accounts, clock })
  function sync(adminActive) {
    directory.syncOidc({
      organizationId: organization.id, issuer: oidc.issuer, at: ++now,
      records: accounts.filter(account => account.issuer === oidc.issuer && account.source === 'oidc')
        .map(account => ({ subject: account.subject, active: account !== accounts[0] || adminActive })),
    })
  }
  sync(true)
  return {
    options: { config, directory, registry, inventory: () => [], clock },
    login,
    subject: admin.subject,
    revokeDirectory: () => sync(false),
    restoreDirectory: () => sync(true),
  }
}
