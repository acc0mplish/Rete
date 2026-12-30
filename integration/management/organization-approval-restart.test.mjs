import assert from 'node:assert/strict'
import test from 'node:test'
import { refreshInterval, setup } from './organization/approval-restart/fixture.mjs'

const list = { action: 'list', query: '' }
const denied = { status: 401, body: { error: 'organization-login-required' } }
const stale = { status: 409, body: { error: 'team-roster-stale' } }
const jobDenied = status => ({ status, message: 'organization_job_denied' })

function success(result) {
  assert.equal(result.status, 200)
  return result.body
}

function assignment({ organizationId, principalId, scopeRevision, version }) {
  return { organizationId, principalId, scopeRevision, version, action: 'assign', memberId: 'viewer', teamId: 'inside-team' }
}

async function assertDenied(client, command, deviceId) {
  assert.deepEqual(await client.teams(), denied)
  assert.deepEqual(await client.assign(command), denied)
  assert.deepEqual(await client.devices(list), denied)
  assert.deepEqual(await client.devices({ action: 'detail', id: deviceId }), denied)
}

async function assertVisible(client, fixture, principalId) {
  const { organizationId, target, outside } = fixture
  const team = success(await client.teams())
  const devices = success(await client.devices(list))
  for (const panel of [team, devices]) {
    assert.equal(panel.organizationId, organizationId)
    assert.equal(panel.principalId, principalId)
  }
  assert.equal(devices.scopeRevision, team.scopeRevision)
  assert.equal(team.canAssign, true)
  assert.deepEqual(team.teams, [{ id: 'inside-team', label: 'Inside team' }])
  assert.deepEqual(team.rows.map(({ id, teamId }) => ({ id, teamId })), [{ id: 'viewer', teamId: null }])
  assert.deepEqual(devices.rows, [{
    id: target.id, name: 'Approval target', siteId: target.siteId, groupId: target.groupId,
  }])
  assert.deepEqual(success(await client.devices({ action: 'detail', id: target.id })).rows, devices.rows)
  assert.deepEqual(await client.devices({ action: 'detail', id: outside.id }), {
    status: 404, body: { error: 'device-not-found' },
  })
  return team
}

test('stored MFA revocation prevents an approved job and survives a console restart', async t => {
  const fixture = await setup(t)
  const { requester, reviewer, target, organizationId, audits, clock } = fixture
  const identity = { issuer: requester.issuer, subject: requester.subject, organizationId }
  const installation = fixture.installation()
  assert.equal(organizationId, 'synthetic-org')
  assert.equal(installation.id, target.id)
  assert.equal(installation.generation, 7)
  assert.equal(installation.reportControl.id, target.id)
  assert.equal(installation.reportControl.generation, 7)
  assert.equal(installation.siteId, target.siteId)
  assert.equal(installation.groupId, target.groupId)

  let current = await fixture.open(true)
  await fixture.refresh()
  const initialPrincipal = current.directory.resolve(identity)
  assert.deepEqual({
    id: initialPrincipal.id, issuer: initialPrincipal.issuer, subject: initialPrincipal.subject,
    organizationId: initialPrincipal.organizationId, role: initialPrincipal.role,
  }, { ...identity, id: requester.id, role: 'admin' })
  assert.equal(current.directory.resolve({ ...identity, organizationId: 'other-org' }), null)

  await current.cookie(requester, ['pwd'])
  const priorCookie = await current.cookie(requester)
  const reviewerCookie = await current.cookie(reviewer)
  assert.notEqual(priorCookie, reviewerCookie)
  const priorClient = current.client(priorCookie)
  const reviewerClient = current.client(reviewerCookie)
  const initialTeam = await assertVisible(priorClient, fixture, requester.id)
  const staleAssignment = assignment(initialTeam)
  const command = { organizationId, deviceId: target.id, action: 'policy.release', dueAt: clock() + refreshInterval }
  assert.throws(() => current.jobs.schedule(priorClient.jobRequest, {
    ...command, organizationId: 'other-org',
  }), jobDenied(400))

  const revokedJob = current.jobs.schedule(priorClient.jobRequest, command)
  assert.throws(() => current.jobs.approve(revokedJob, priorClient.jobRequest), jobDenied(403))
  assert.ok(current.jobs.approve(revokedJob, reviewerClient.jobRequest))
  assert.throws(() => current.jobs.run(revokedJob), jobDenied(409))
  // Leave an approved handle unconsumed so restart replay is independent of run consuming revokedJob.
  const pendingJob = current.jobs.schedule(priorClient.jobRequest, command)
  assert.ok(current.jobs.approve(pendingJob, reviewerClient.jobRequest))

  fixture.setRequesterActive(false)
  fixture.advance(refreshInterval)
  await fixture.refresh()
  assert.equal(clock(), command.dueAt)
  assert.equal(current.directory.resolve(identity), null)
  assert.throws(() => current.jobs.run(revokedJob), jobDenied(503))
  assert.throws(() => current.jobs.run(revokedJob), jobDenied(409))
  await assertDenied(priorClient, staleAssignment, target.id)
  await assertVisible(reviewerClient, fixture, reviewer.id)
  assert.deepEqual(audits, [])
  assert.deepEqual(fixture.teamActions(), [])
  assert.deepEqual(fixture.installation(), installation)

  const revokedGeneration = current.directory.generation()
  fixture.closeDirectory()
  current = await fixture.open()
  assert.equal(current.directory.generation(), revokedGeneration)
  assert.equal(current.directory.resolve(identity), null)
  const replayClient = current.client(priorCookie)
  await assertDenied(replayClient, staleAssignment, target.id)
  assert.throws(() => current.jobs.run(pendingJob), jobDenied(409))

  fixture.setRequesterActive(true)
  fixture.advance(refreshInterval)
  await fixture.refresh()
  assert.equal(current.directory.generation(), revokedGeneration + 1)
  const restored = current.directory.resolve(identity)
  assert.equal(restored.id, requester.id)
  assert.equal(restored.organizationId, organizationId)
  assert.notEqual(restored.revision, initialPrincipal.revision)
  await assertDenied(replayClient, staleAssignment, target.id)
  assert.throws(() => current.jobs.schedule(replayClient.jobRequest, { ...command, dueAt: clock() }), jobDenied(401))
  for (const oldJob of [revokedJob, pendingJob]) {
    assert.throws(() => current.jobs.run(oldJob), jobDenied(409))
  }

  const freshCookie = await current.cookie(requester)
  const freshReviewerCookie = await current.cookie(reviewer)
  assert.equal(new Set([priorCookie, reviewerCookie, freshCookie, freshReviewerCookie]).size, 4)
  const fresh = current.client(freshCookie)
  const freshTeam = await assertVisible(fresh, fixture, requester.id)
  assert.notEqual(freshTeam.scopeRevision, initialTeam.scopeRevision)
  assert.deepEqual(await fresh.assign(staleAssignment), stale)
  const freshAssignment = assignment(freshTeam)
  assert.deepEqual(await fresh.assign({ ...freshAssignment, organizationId: 'other-org' }), {
    status: 403, body: { error: 'team-forbidden' },
  })
  assert.deepEqual(fixture.teamActions(), [])
  assert.deepEqual(audits, [])

  const assigned = success(await fresh.assign(freshAssignment))
  assert.deepEqual(assigned.rows.map(({ id, teamId }) => ({ id, teamId })), [{ id: 'viewer', teamId: 'inside-team' }])
  assert.deepEqual(fixture.teamActions(), [{ action: 'assign', status: 200 }])
  const freshCommand = { ...command, dueAt: clock() }
  const freshJob = current.jobs.schedule(fresh.jobRequest, freshCommand)
  assert.ok(current.jobs.approve(freshJob, current.client(freshReviewerCookie).jobRequest))
  assert.deepEqual(current.jobs.run(freshJob), { status: 'reviewed' })
  assert.deepEqual(audits, [{
    ...freshCommand, target, requesterId: requester.id, approverId: reviewer.id, checkedAt: clock(),
  }])
  assert.deepEqual(fixture.installation(), installation)
})
