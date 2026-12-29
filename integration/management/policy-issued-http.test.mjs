import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { createPolicyIssued } from './registry/policy-issued.mjs'
import { createPolicyIssuedHttp } from './registry/policy-issued-http.mjs'
import { policySource } from './registry/policy-review.mjs'

const base = '/local/policy-issued'
const start = 10_000
const login = { owner: 'owner-login', reviewer: 'reviewer-login', other: 'other-owner-login' }
const deviceId = 'pc1'
const generation = 7

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-policy-issued-'))
  const path = join(directory, 'registry.sqlite')
  const issuer = 'https://synthetic.invalid'
  const members = ['owner', 'reviewer'].map(id => ({ id, issuer, subject: id, role: 'admin', sites: ['site'] }))
  const [owner, reviewer] = members
  const organizationId = 'org'
  const registry = createRegistry({
    db: path, organization: { id: organizationId, label: 'Fixture' },
    sites: [{ id: 'site', label: 'Fixture' }], members,
    devices: [{ id: deviceId, name: deviceId, generation, site: 'site', fingerprint: 'a'.repeat(64) }],
  })
  const grant = (member, revision) => ({
    member, revision, organizationId, source: policySource, issuedAt: start - 1, expiresAt: start + 200,
  })
  const logins = new Map([
    [login.owner, grant(owner, 'owner-revision')],
    [login.reviewer, grant(reviewer, 'reviewer-revision')],
    [login.other, grant(owner, 'other-revision')],
  ])
  let time = start
  const issued = createPolicyIssued({ path, registry, organizationId, resolveLogin: id => logins.get(id), clock: () => time })
  const db = new DatabaseSync(path)
  let onAuthenticate
  let handle
  const server = createServer(async (req, res) => {
    if (!await handle(req, res)) res.writeHead(404).end()
  })
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    db.close()
    issued.close()
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  const origin = 'http://127.0.0.1:' + port
  handle = createPolicyIssuedHttp({
    issued, origin,
    authenticate(req) {
      const match = /^fixture-login=([a-z-]+)$/.exec(req.headers.cookie ?? '')
      const reference = match?.[1]
      const live = logins.has(reference) ? reference : null
      onAuthenticate?.()
      return live
    },
  })

  function post(reference, url, body = {}, headers = {}) {
    const raw = typeof body === 'string' ? body : JSON.stringify(body)
    return new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path: url, method: 'POST', agent: false, headers: {
        origin, cookie: 'fixture-login=' + reference, 'content-type': 'application/json',
        'content-length': Buffer.byteLength(raw), ...headers,
      } }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('error', reject)
        res.on('end', () => {
          try {
            const raw = Buffer.concat(chunks).toString()
            resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null })
          } catch (error) {
            reject(error)
          }
        })
      })
      req.on('error', reject)
      req.end(raw)
    })
  }
  const device = () => registry.detail(owner, deviceId).device
  const target = () => ({ id: deviceId, editVersion: device().editVersion })
  const input = (version = 1) => ({
    version, notBefore: time, expiresAt: time + 100, restoreFrom: null,
    draft: { module: 'terminal', organization: 'deny', group: null, device: null, targets: [target()] },
  })
  return {
    db, device, input, logins, post, time: next => { time = next },
    move: () => registry.assign(owner, { targets: [target()], changes: { group: 'Moved' } }),
    rotateDuringRequest(reference) {
      onAuthenticate = () => {
        onAuthenticate = undefined
        logins.delete(reference)
      }
    },
    async open(version) {
      const response = await post(login.owner, base, input(version))
      assert.equal(response.status, 201)
      return { ...response.body, route: action => base + '/' + response.body.flowId + '/' + action }
    },
  }
}

function rejected(response, status, code) {
  assert.deepEqual(response, { status, body: { code } })
}

test('two local logins approve and publish one bound flow with a delivery receipt', async t => {
  const f = await fixture(t)
  const { flowId, digest, route } = await f.open()
  assert.match(flowId, /^[0-9a-f-]{36}$/)
  rejected(await f.post(login.owner, route('publish')), 409, 'stale-policy-release')
  rejected(await f.post(login.other, route('approve')), 403, 'independent-policy-review-required')
  rejected(await f.post(login.reviewer, route('approve'), { digest }), 400, 'invalid-policy-issued')
  assert.equal((await f.post(login.reviewer, route('approve'))).status, 200)
  rejected(await f.post(login.reviewer, route('publish')), 403, 'invalid-policy-proof')
  rejected(await f.post(login.other, route('publish')), 403, 'invalid-policy-proof')

  const attempts = await Promise.all([f.post(login.owner, route('publish')), f.post(login.owner, route('publish'))])
  assert.deepEqual(attempts.map(result => result.status).sort(), [200, 409])
  const { body: published } = attempts.find(result => result.status === 200)
  assert.equal(published.audit.digest, digest)
  assert.equal(published.audit.at, start)
  assert.notEqual(published.audit.requester, published.audit.reviewer)
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM policy_release_audit').get().n, 1)
  rejected(await f.post(login.owner, route('deliver'), { deviceId, generation: 8 }), 400, 'invalid-policy-issued')
  rejected(await f.post(login.owner, route('deliver'), { deviceId: 'pc2' }), 409, 'stale-policy-release')
  rejected(await f.post(login.owner, route('acknowledge'), { deviceId, digest }), 409, 'stale-policy-release')
  const delivery = await f.post(login.owner, route('deliver'), { deviceId })
  assert.equal(delivery.status, 200)
  assert.equal(delivery.body.digest, digest)
  assert.equal(delivery.body.generation, generation)
  assert.equal(delivery.body.decision, 'deny')
  assert.equal(delivery.body.acknowledgedAt, null)
  rejected(await f.post(login.owner, route('acknowledge'), { deviceId, digest: 'f'.repeat(64) }),
    409, 'stale-policy-release')
  const reviewer = f.logins.get(login.reviewer)
  f.logins.delete(login.reviewer)
  rejected(await f.post(login.owner, route('acknowledge'), { deviceId, digest }), 403, 'invalid-policy-proof')
  f.logins.set(login.reviewer, reviewer)
  f.time(start + 1)
  const receipt = await f.post(login.owner, route('acknowledge'), { deviceId, digest })
  assert.deepEqual(receipt, { status: 200, body: {
    organizationId: 'org', deviceId, generation, version: 1, digest, acceptedAt: start, acknowledgedAt: start + 1,
  } })
  assert.deepEqual(await f.post(login.owner, route('acknowledge'), { deviceId, digest }), receipt)
})

test('local policy writes reject remote scope, stale logins, tampering and changed targets', async t => {
  const f = await fixture(t)
  const { route, digest, manifest } = await f.open()
  rejected(await f.post(login.reviewer, route('approve'), {}, { origin: 'https://wrong.invalid' }),
    403, 'invalid-policy-proof')
  rejected(await f.post(login.reviewer, route('approve'), {}, { authorization: 'Bearer synthetic' }),
    403, 'invalid-policy-proof')
  rejected(await f.post(login.owner, base, { ...f.input(2), reviewer: login.reviewer }), 400, 'invalid-policy-issued')
  const duplicate = JSON.stringify(f.input(2)).replace('"organization":"deny"', '"organization":"allow","organization":"deny"')
  rejected(await f.post(login.owner, base, duplicate), 400, 'invalid-policy-issued')

  const reviewer = f.logins.get(login.reviewer)
  f.logins.set(login.reviewer, { ...reviewer, source: 'remote-session' })
  rejected(await f.post(login.reviewer, route('approve')), 403, 'invalid-policy-proof')
  f.logins.set(login.reviewer, reviewer)
  f.rotateDuringRequest(login.reviewer)
  rejected(await f.post(login.reviewer, route('approve')), 409, 'stale-session')
  f.logins.set(login.reviewer, reviewer)
  assert.equal((await f.post(login.reviewer, route('approve'))).status, 200)
  for (const change of [{ organizationId: 'other' }, { expiresAt: start }, { source: 'remote-session' }]) {
    f.logins.set(login.reviewer, { ...reviewer, ...change })
    rejected(await f.post(login.owner, route('publish')), 403, 'invalid-policy-proof')
  }
  f.logins.set(login.reviewer, { ...reviewer, revision: 'replaced' })
  rejected(await f.post(login.owner, route('publish')), 409, 'stale-policy-release')
  f.logins.set(login.reviewer, reviewer)
  assert.deepEqual(f.move(), { updated: 1 })
  rejected(await f.post(login.owner, route('publish')), 409, 'stale-preview')
  const { editVersion, group, site } = f.device()
  assert.equal(group.label, 'Moved')
  assert.notEqual(editVersion, manifest.draft.targets[0].editVersion)
  f.time(start + 1)
  const next = await f.open(2)
  assert.notEqual(next.digest, digest)
  assert.equal(next.manifest.version, 2)
  assert.equal(next.manifest.requestedAt, start + 1)
  assert.equal(next.manifest.notBefore, start + 1)
  assert.equal(next.manifest.expiresAt, start + 101)
  assert.deepEqual(next.manifest.draft.targets, [{ id: deviceId, editVersion }])
  assert.deepEqual(next.manifest.targets, [{ id: deviceId, generation, siteId: site.id, groupId: group.id, proposed: 'deny' }])
  assert.equal((await f.post(login.reviewer, next.route('approve'))).status, 200)
  f.time(start + 101)
  rejected(await f.post(login.owner, next.route('publish')), 409, 'stale-policy-release')
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM policy_release_audit').get().n, 0)
})
