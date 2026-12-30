import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSessionJobs } from './adapter.mjs'

const organizationId = 'localtest'
const stamp = 10100
const row = { id: 'job-device', generation: 1, siteId: 's1', groupId: 'grp1' }
const cookieA = 'a'.repeat(43)
const cookieB = 'b'.repeat(43)
const requests = {
  a: { socket: { encrypted: true }, headers: { cookie: `__Host-rete-session=${cookieA}` } },
  b: { socket: { encrypted: true }, headers: { cookie: `__Host-rete-session=${cookieB}` } },
}
const sessions = {
  a: { issuer: 'fixture', subject: 'local-user', organizationId, sessionRevision: 'synthetic-request' },
  b: { issuer: 'fixture', subject: 'local-approver', organizationId, sessionRevision: 'synthetic-approve' },
}
const people = {
  'local-user': {
    issuer: 'fixture', subject: 'local-user', organizationId, id: 'operator',
    enabled: true, label: 'fixture requester', role: 'admin', source: 'oidc',
    revision: 'rev1', syncedAt: stamp,
    permissions: ['policy.release', 'request.approve'],
    sites: [row.siteId], groups: [row.groupId],
  },
  'local-approver': {
    issuer: 'fixture', subject: 'local-approver', organizationId, id: 'approver',
    enabled: true, label: 'fixture approver', role: 'admin', source: 'oidc',
    revision: 'rev2', syncedAt: stamp,
    permissions: ['policy.release', 'request.approve'],
    sites: [row.siteId], groups: [row.groupId],
  },
}

function sessionKey(req) {
  const cookie = req.headers.cookie
  return cookie.endsWith(cookieA) ? 'a' : 'b'
}

function fixture({ initial = { a: true, b: true }, live = { a: true, b: true } } = {}) {
  const audit = []
  const initialMfa = { ...initial }
  const liveMfa = { ...live }
  const jobs = createSessionJobs({
    organizationId,
    clock: () => stamp,
    jobAudit(event) {
      audit.push(event)
      return true
    },
    directory: { resolve: ({ subject }) => people[subject] },
    inventory: () => [row],
    registry: {
      detail: () => ({
        scopeRevision: 'scope-v1',
        device: {
          id: row.id,
          site: { id: row.siteId },
          group: { id: row.groupId, siteId: row.siteId },
          enrollment: { generation: 1 },
          reportControl: { id: row.id, generation: 1 },
        },
      }),
    },
    authenticate(req) {
      const key = sessionKey(req)
      return { ...sessions[key], mfa: initialMfa[key] }
    },
    liveLogin(ref) {
      const key = Object.keys(sessions).find(name => sessions[name].sessionRevision === ref)
      return key === undefined ? undefined : { ...sessions[key], mfa: liveMfa[key] }
    },
  })
  return {
    jobs,
    audit,
    setLive(key, value) { liveMfa[key] = value },
  }
}

const command = { organizationId, deviceId: row.id, action: 'policy.release', dueAt: stamp }

test('mfa true accepts the initial session and live lookup', () => {
  const { jobs } = fixture()
  const job = jobs.schedule(requests.a, command)
  assert.equal(typeof job, 'object')
  assert.ok(job !== null)
  assert.ok(Object.isFrozen(job))
  const approval = jobs.approve(job, requests.b)
  assert.ok(approval)
  assert.deepEqual(jobs.run(job), { status: 'reviewed' })
})

test('no audit is recorded for rejected requests', () => {
  const { jobs, audit } = fixture({ initial: { a: false, b: true } })
  assert.throws(
    () => jobs.schedule(requests.a, command),
    error => error.status === 401,
  )
  assert.deepEqual(audit, [])
})

test('initial and live mfa evidence must be the boolean true', () => {
  const invalid = [false, 'true', 'false', 0, 1, null, undefined, {}, [], new Boolean(true)]
  for (const value of invalid) {
    for (const stage of ['initial', 'live']) {
      const options = stage === 'initial'
        ? { initial: { a: value, b: true } }
        : { live: { a: value, b: true } }
      const { jobs, audit } = fixture(options)
      const expectedStatus = stage === 'initial' ? 401 : 503
      assert.throws(
        () => jobs.schedule(requests.a, command),
        error => {
          assert.equal(error.status, expectedStatus, `${stage} ${String(value)}`)
          return true
        },
      )
      assert.deepEqual(audit, [], `${stage} ${String(value)} must not audit`)
    }
  }
})

test('previously approved work is denied when live mfa evidence is no longer true', () => {
  const { jobs, audit, setLive } = fixture()
  const job = jobs.schedule(requests.a, command)
  assert.ok(jobs.approve(job, requests.b))
  setLive('a', false)
  setLive('b', false)
  assert.throws(
    () => jobs.run(job),
    error => {
      assert.equal(error.status, 503)
      return true
    },
  )
  assert.deepEqual(audit, [])
})
