import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createWorkspaceSession } from './session-http.mjs'
import {
  actionHeader, assertDenied, assertSession, launchPair, revisionHeader,
  sessionPath, sessionRequest, sessionResponse, workspaceOrigin,
} from './session-test-kit.mjs'

const signedCookie = '__Host-rete-session=' + 'S'.repeat(43)
const scopeRevision = 'a'.repeat(32)
const otherRevision = 'b'.repeat(32)

function unexpectedFixtureCall() {
  assert.fail('Rejected request reached the workspace fixture')
}

const rejectingFixture = {
  workspaceLogin: unexpectedFixtureCall,
  workspaceCurrent: unexpectedFixtureCall,
  workspaceLogout: unexpectedFixtureCall,
}

test('session route rejects forged transport and malformed requests before dispatch', async t => {
  let fixtureCalls = 0
  const trackCall = () => { fixtureCalls++ }
  const session = createWorkspaceSession({
    workspaceLogin: trackCall, workspaceCurrent: trackCall, workspaceLogout: trackCall,
  }, workspaceOrigin)
  const launch = launchPair(session)
  const cases = [
    ['GET', { method: 'GET' }, [405]],
    ['preflight', { method: 'OPTIONS' }, [405]],
    ['query string', { path: sessionPath + '?login=1' }, [400, 403, 405]],
    ['trailing slash', { path: sessionPath + '/' }, [400, 403, 405]],
    ['plaintext', { encrypted: false }, [403]],
    ['wrong authority', { headers: { host: 'localhost:9443' } }, [403]],
    ['absent origin', { headers: { origin: undefined } }, [403]],
    ['wrong port', { headers: { origin: 'https://127.0.0.1:9444' } }, [403]],
    ['origin suffix', { headers: { origin: workspaceOrigin + '/' } }, [403]],
    ['cross origin', { headers: { origin: 'https://other.invalid' } }, [403]],
    ['cross site', { headers: { 'sec-fetch-site': 'cross-site' } }, [403]],
    ['no cors', { headers: { 'sec-fetch-mode': 'no-cors' } }, [403]],
    ['missing fetch metadata', { headers: { 'sec-fetch-mode': undefined } }, [403]],
    ['duplicate origin', { duplicates: [['Origin', workspaceOrigin]] }, [400, 403]],
    ['duplicate host', { duplicates: [['Host', '127.0.0.1:9443']] }, [400, 403]],
    ['duplicate action', { duplicates: [[actionHeader, 'login']] }, [400, 403]],
    ['duplicate cookie header', { duplicates: [['Cookie', launch]] }, [400, 403]],
    ['duplicate launch pair', { headers: { cookie: launch + '; ' + launch } }, [400, 401, 403]],
    ['duplicate session pair', { headers: { cookie: [launch, signedCookie, signedCookie].join('; ') } }, [400, 401, 403]],
    ['no launch cookie', { headers: { cookie: signedCookie } }, [401, 403]],
    ['wrong launch token', { headers: { cookie: '__Secure-rete-launch=' + 'X'.repeat(43) } }, [401, 403]],
    ['malformed launch token', { headers: { cookie: launch + '!' } }, [400, 401, 403]],
    ['unknown action', { headers: { [actionHeader]: 'start' } }, [400, 403]],
    ['missing action', { headers: { [actionHeader]: undefined } }, [400, 403]],
    ['revision on login', { headers: { [revisionHeader]: scopeRevision } }, [400, 403]],
    ['nonempty body', { headers: { 'content-length': '1' } }, [400]],
    ['unexpected body bytes', { headers: { 'content-length': '0' }, body: 'x' }, [400]],
    ['noncanonical zero', { headers: { 'content-length': '00' } }, [400]],
    ['duplicate length', { headers: { 'content-length': '0' }, duplicates: [['Content-Length', '0']] }, [400]],
    ['chunked framing', { headers: { 'transfer-encoding': 'chunked' } }, [400]],
  ]

  for (const [name, options, statuses] of cases) {
    await t.test(name, async () => {
      const response = await sessionResponse(session, sessionRequest('login', launch, options))
      assertDenied(response, statuses, [launch.split('=')[1], scopeRevision])
      assert.equal(fixtureCalls, 0)
    })
  }
})

test('launch cookies are isolated per responder and required even with a session cookie', async () => {
  let currentCalls = 0
  const fixture = {
    ...rejectingFixture,
    workspaceCurrent() { currentCalls++; return { scopeRevision } },
  }
  const first = createWorkspaceSession(fixture, workspaceOrigin)
  const second = createWorkspaceSession(fixture, workspaceOrigin)
  const launch = launchPair(first)
  assert.notEqual(launchPair(second), launch)
  const response = await sessionResponse(second, sessionRequest('current', launch + '; ' + signedCookie))
  assertDenied(response, [401, 403], [scopeRevision])
  assert.equal(currentCalls, 0)
})

test('logout validates revision shape before dispatch and never clears cookies', async () => {
  const calls = []
  const session = createWorkspaceSession({
    ...rejectingFixture,
    workspaceCurrent: cookie => cookie === signedCookie ? { scopeRevision } : null,
    workspaceLogout(cookie, revision) {
      calls.push([cookie, revision])
      return cookie === signedCookie && revision === scopeRevision
    },
  }, workspaceOrigin)
  const cookie = launchPair(session) + '; ' + signedCookie
  const send = (revision, duplicates = []) => sessionResponse(session, sessionRequest('logout', cookie, {
    headers: { [revisionHeader]: revision, 'content-length': '0' }, duplicates,
  }))

  for (const revision of [undefined, '', scopeRevision.toUpperCase(), scopeRevision.slice(1), scopeRevision + ', ' + scopeRevision]) {
    assertDenied(await send(revision), [400, 403], [scopeRevision])
  }
  assertDenied(await send(scopeRevision, [[revisionHeader, scopeRevision]]), [400, 403], [scopeRevision])
  assert.deepEqual(calls, [])
  assertDenied(await send(otherRevision), [409], [scopeRevision, otherRevision])
  const response = await send(scopeRevision)
  assert.equal(response.status, 204)
  assert.equal(response.body, '')
  assert.equal(response.headers['set-cookie'], undefined)
  assert.deepEqual(calls.at(-1), [signedCookie, scopeRevision])
  assert.equal(calls.filter(([, revision]) => revision === scopeRevision).length, 1)
})

test('simultaneous login requests from one launch invoke the issuer once', async () => {
  let release
  let entered
  const pending = new Promise(resolve => { release = resolve })
  const invoked = new Promise(resolve => { entered = resolve })
  let calls = 0
  const session = createWorkspaceSession({
    ...rejectingFixture,
    workspaceCurrent: cookie => cookie === signedCookie ? { scopeRevision } : null,
    async workspaceLogin() {
      calls++
      entered()
      await pending
      return { cookie: signedCookie, scopeRevision }
    },
  }, workspaceOrigin)
  const launch = launchPair(session)
  const login = () => sessionResponse(session, sessionRequest('login', launch))
  const first = login()
  let duplicates
  try {
    await Promise.race([
      invoked,
      first.then(() => assert.fail('Login completed without invoking the issuer')),
    ])
    duplicates = [login(), login()]
  } finally {
    release()
  }
  const [winner, ...rejected] = await Promise.all([first, ...duplicates])
  assertSession(winner, scopeRevision)
  for (const response of rejected) assertDenied(response, [409], [scopeRevision])
  assert.equal(calls, 1)
})

test('issuer failure stays generic and permits a subsequent manual login', async () => {
  let calls = 0
  const session = createWorkspaceSession({
    ...rejectingFixture,
    workspaceCurrent: () => null,
    async workspaceLogin() {
      if (++calls === 1) throw new Error('Private issuer detail: ' + signedCookie + scopeRevision)
      return { cookie: signedCookie, scopeRevision }
    },
  }, workspaceOrigin)
  const launch = launchPair(session)
  const login = () => sessionResponse(session, sessionRequest('login', launch))
  assertDenied(await login(), [503], ['Private issuer detail', scopeRevision])
  assertSession(await login(), scopeRevision)
  assert.equal(calls, 2)
})
