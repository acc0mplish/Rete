import assert from 'node:assert/strict'
import test from 'node:test'
import { enrollmentHoldFixture } from './tests/enrollment-hold-fixture.mjs'

const api = '/api/management'
const hold = api + '/enrollment-hold'
const history = hold + '/history'

async function scopeFor(browser, role) {
  const session = await browser(api + '/me', { role })
  assert.equal(session.status, 200)
  assert.match(session.body.scopeRevision, /^[0-9a-f]{64}$/)
  return session.body.scopeRevision
}

function expectError(response, status, code) {
  assert.deepEqual(response, { status, body: { code } })
}

test('HTTPS hold history requires the current administrator session and a single scope', async t => {
  const { browser, authorization } = await enrollmentHoldFixture(t)
  const scope = await scopeFor(browser, 'admin')
  const viewerScope = await scopeFor(browser, 'viewer')
  expectError(await browser(history, { scope, role: null }), 401, 'unauthenticated')
  expectError(await browser(history, { scope: viewerScope, role: 'viewer' }), 403, 'forbidden')

  for (const revision of [undefined, [scope, scope], viewerScope, 'invalid']) {
    expectError(await browser(history, { scope: revision }), 403, 'forbidden')
  }
  for (const role of [null, 'admin']) {
    expectError(await browser(history, { scope, role, headers: ['Authorization', authorization] }),
      401, 'unauthenticated')
  }
  for (const query of ['?', '?limit=1']) {
    expectError(await browser(history + query, { scope }), 400, 'invalid-query')
  }
  expectError(await browser(history, { scope, body: '{}' }), 400, 'invalid-query')
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    expectError(await browser(history, { scope, method }), 404, 'not-found')
  }
  assert.deepEqual(await browser(history, { scope }), {
    status: 200, body: { scopeRevision: scope, sequence: 0, events: [] },
  })
})

test('HTTPS hold history retains the newest twenty changes after restart and rejects the retired scope', async t => {
  const fixture = await enrollmentHoldFixture(t)
  const { browser } = fixture
  const scope = await scopeFor(browser, 'admin')
  const initial = await browser(hold, { scope })
  assert.equal(initial.status, 200)
  assert.equal(initial.body.sequence, 0)
  let state = initial.body
  const events = []

  async function expectHistory(scopeRevision, sequence) {
    assert.deepEqual(await browser(history, { scope: scopeRevision }), {
      status: 200, body: { scopeRevision, sequence, events: events.slice(0, 20) },
    })
  }

  for (let sequence = 1; sequence <= 21; sequence++) {
    const action = sequence % 2 === 1 ? 'pause' : 'resume'
    const response = await browser(hold, {
      scope, method: 'POST', headers: ['Origin', fixture.origin],
      body: JSON.stringify({ action, revision: state.revision }),
    })
    assert.equal(response.status, 200)
    state = response.body
    assert.equal(state.sequence, sequence)
    assert.equal(state.paused, action === 'pause')
    assert.match(state.changedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    assert.equal(state.changedAt, new Date(state.changedAt).toISOString())
    events.unshift({ sequence, action, changedAt: state.changedAt, approved: 0, proofs: 0, codes: 0 })
    if ([1, 20, 21].includes(sequence)) await expectHistory(scope, sequence)
  }
  assert.deepEqual(await browser(hold, { scope }), { status: 200, body: state })

  await fixture.start('replacement-admin')
  const newScope = await scopeFor(browser, 'admin')
  assert.notEqual(newScope, scope)
  expectError(await browser(history, { scope }), 403, 'forbidden')
  await expectHistory(newScope, 21)
})
