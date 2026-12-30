import assert from 'node:assert/strict'
import { createDirectoryRefresh } from '../directory-storage/refresh.mjs'
import { assertLdapLab } from './guard.mjs'
import { createLdapGuest } from './guest.mjs'
import {
  assertAccess, assertScopedAccess, createFixtureStore, fixtureSessions, organizationId, viewer,
} from './live-access.mjs'
import { createLdapProvider } from './provider.mjs'

const interval = 60_000
const full = ['device.read', 'export']
const reader = ['device.read']

async function assertLateReadDiscarded(directory, clock, caFile) {
  const provider = createLdapProvider({ organizationId, issuer: viewer.issuer, clock, caFile })
  let batch
  try {
    batch = await provider.read()
  } catch {
    throw new Error('LDAP fixture could not prepare a late response')
  }
  const late = Promise.withResolvers()
  let signal
  const refresh = createDirectoryRefresh({
    directory, organizationId, clock, timeoutMs: 50,
    providers: [{ ...provider, read: observedSignal => {
      signal = observedSignal
      return late.promise
    } }],
  })
  try {
    assert.deepEqual(await refresh.tick(), ['unavailable'])
    assert.equal(signal?.aborted, true, 'refresh deadline aborted the pending read')
    late.resolve(batch)
    await late.promise
    assert.equal(directory.generation(), 2)
    assertAccess(directory, reader)
  } finally {
    late.resolve(undefined)
    refresh.close()
  }
}

export async function runLdapFixture(t) {
  assertLdapLab()
  const guest = await createLdapGuest(t)
  let now = 1_800_000_000_000
  const clock = () => now
  const store = createFixtureStore(t, clock)
  let directory = store.directory
  let refresh
  t.after(() => refresh?.close())

  function providerWith(caFile) {
    return createLdapProvider({ organizationId, issuer: viewer.issuer, clock, caFile })
  }

  function refreshWith(provider) {
    assert.equal(provider.source, 'ldap')
    return createDirectoryRefresh({ directory, organizationId, clock, providers: [provider] })
  }

  async function apply(generation, permissions) {
    assert.deepEqual(await refresh.tick(), ['applied'])
    assert.equal(directory.generation(), generation)
    assertAccess(directory, permissions)
  }

  assert.equal(directory.generation(), 0)
  assertAccess(directory, [])
  await guest.replace('both')
  const trusted = providerWith(guest.caFile)
  refresh = refreshWith(trusted)
  await apply(1, full)
  const initialSessions = fixtureSessions(directory, clock)
  const fullToken = await initialSessions.open('login-full')
  assertScopedAccess(await initialSessions.actor(fullToken), clock, true)

  await guest.replace('reader')
  now += interval - 1
  assert.deepEqual(await refresh.tick(), ['deferred'])
  assert.equal(directory.generation(), 1)
  assertAccess(directory, full)
  now += 1
  await apply(2, reader)
  await initialSessions.assertChanged(fullToken)
  const narrowedToken = await initialSessions.open('login-narrowed')
  assert.equal((await initialSessions.actor(narrowedToken)).permissions.includes('export'), false)
  assertScopedAccess(await initialSessions.actor(narrowedToken), clock, false)

  const beforeFailure = directory.resolve(viewer)
  // The viewer matches inetOrgPerson but lacks the mapping's required employeeType.
  await guest.replace('invalid')
  now += interval
  await assert.rejects(trusted.read(), { message: 'invalid-directory-payload' })
  assert.deepEqual(await refresh.tick(), ['unavailable'])
  assert.equal(directory.generation(), 2)
  assertAccess(directory, reader)
  const retained = directory.resolve(viewer)
  assert.equal(retained.syncedAt, beforeFailure.syncedAt)
  assert.equal(retained.revision === beforeFailure.revision, true, 'invalid mapping kept revision')
  const retainedActor = await initialSessions.actor(narrowedToken)
  assert.equal(retainedActor.source, 'ldap')
  assertScopedAccess(retainedActor, clock, false)

  // Present a valid wider snapshot with an untrusted certificate pin.
  await guest.replace('both')
  now += interval
  const wrong = refreshWith(providerWith(guest.wrongCaFile))
  try {
    assert.deepEqual(await wrong.tick(), ['unavailable'])
    assert.deepEqual(await wrong.tick(), ['deferred'])
  } finally {
    wrong.close()
  }
  await assertLateReadDiscarded(directory, clock, guest.caFile)
  assert.equal(directory.generation(), 2)
  assertAccess(directory, reader)
  const afterFailure = directory.resolve(viewer)
  assert.equal(afterFailure?.syncedAt, beforeFailure.syncedAt)
  assert.equal(afterFailure?.revision === beforeFailure.revision, true, 'failed refresh kept revision')
  assert.equal((await initialSessions.actor(narrowedToken)).source, 'ldap')
  assertScopedAccess(await initialSessions.actor(narrowedToken), clock, false)

  // Close the SQLite connection, reject a floor above the persisted generation, then reopen.
  refresh.close()
  assert.throws(() => store.reopen(3))
  directory = store.reopen(2)
  assert.equal(directory.generation(), 2)
  assertAccess(directory, reader)
  assert.equal(directory.resolve(viewer)?.syncedAt, beforeFailure.syncedAt)
  refresh = refreshWith(providerWith(guest.caFile))

  const sessions = fixtureSessions(directory, clock)
  const observedRevocation = await sessions.open('login-before-disable')
  assertScopedAccess(await sessions.actor(observedRevocation), clock, false)
  const uncheckedRevocation = await sessions.open('login-before-removal')
  await guest.replace('disabled')
  await apply(3, [])
  await sessions.assertNoMembership(observedRevocation)
  await sessions.assertNoNewSession('login-disabled')

  await guest.replace('removed')
  now += interval
  await apply(4, [])
  await sessions.assertNoNewSession('login-removed')

  await guest.replace('restored')
  now += interval
  await apply(5, full)
  await sessions.assertInvalid(observedRevocation)
  await sessions.assertChanged(uncheckedRevocation)
  const restoredToken = await sessions.open('login-restored')
  assert.equal((await sessions.actor(restoredToken)).source, 'ldap')
  assertScopedAccess(await sessions.actor(restoredToken), clock, true)

  now += 300_000
  assertAccess(directory, full)
  assert.equal((await sessions.actor(restoredToken)).source, 'ldap')
  now += 1
  assertAccess(directory, [])
  await sessions.assertNoMembership(restoredToken)
  await sessions.assertNoNewSession('login-expired')
  assert.equal(directory.generation(), 5)

  await apply(6, full)
  const beforeEmpty = await sessions.open('login-before-empty')
  await guest.replace('empty')
  now += interval
  await apply(7, [])
  await sessions.assertNoMembership(beforeEmpty)
  await sessions.assertNoNewSession('login-empty')
  refresh.close()
  directory = store.reopen(7)
  assert.equal(directory.generation(), 7)
  assertAccess(directory, [])
  await guest.stop()
}
