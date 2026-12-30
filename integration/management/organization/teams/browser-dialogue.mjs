import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { command, setup } from './checks-fixture.mjs'
import { snapshot, noLeaks } from './checks-wire.mjs'

const alias = 'Sample alias'
const maxLine = 2048
const cleanups = []

async function main() {
  const fixture = await setup({ after: cleanup => cleanups.push(cleanup) })
  const cookie = await fixture.cookie()
  let current
  let phase = 'initial'

  function accept(response) {
    const body = snapshot(response, fixture.clock())
    assert.equal(body.organizationId, 'synthetic-org')
    assert.equal(body.principalId, 'admin')
    assert.ok(body.canAssign && body.canEdit)
    assert.deepEqual(body.teams.map(team => team.id).sort(), ['inside', 'second'])
    assert.deepEqual(body.rows, [{
      id: 'viewer', label: 'viewer', eligibleTeamIds: ['inside', 'second'],
      teamId: phase === 'initial' ? null : 'inside',
      alias: phase === 'edited' ? alias : null,
    }])
    if (current) assert.equal(body.scopeRevision, current.scopeRevision)
    current = body
    return { status: 200, body }
  }

  async function dispatch(input) {
    if (isDeepStrictEqual(input, { op: 'read' })) {
      const response = await fixture.read(cookie)
      if (phase === 'revoked') {
        assert.ok(response.status === 401 || response.status === 403)
        return { status: response.status }
      }
      if (current) assert.equal(response.body?.version, current.version)
      return accept(response)
    }
    if (isDeepStrictEqual(input, { op: 'revoke' }) && phase === 'edited') {
      fixture.revokeDirectory()
      phase = 'revoked'
      current = undefined
      return { status: 204 }
    }
    if (current && (phase === 'initial' || phase === 'assigned')) {
      const assigning = phase === 'initial'
      const expected = command(current, assigning ? 'assign' : 'edit', assigning ? 'inside' : alias)
      if (isDeepStrictEqual(input, { op: 'change', command: expected })) {
        const response = await fixture.change(cookie, input.command)
        assert.notEqual(response.body?.version, current.version)
        phase = assigning ? 'assigned' : 'edited'
        return accept(response)
      }
    }
    return { status: 400 }
  }

  let pending = Buffer.alloc(0)
  for await (const chunk of process.stdin) {
    pending = Buffer.concat([pending, chunk])
    let newline
    while ((newline = pending.indexOf(10)) !== -1) {
      assert.ok(newline > 0 && newline <= maxLine)
      const input = JSON.parse(pending.subarray(0, newline).toString('utf8'))
      pending = pending.subarray(newline + 1)
      const response = await dispatch(input)
      noLeaks(response, [cookie.split('=')[1]])
      process.stdout.write(JSON.stringify(response) + '\n')
    }
    assert.ok(pending.length <= maxLine)
  }
  assert.equal(pending.length, 0)
}

try {
  try {
    await main()
  } finally {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup()
      } catch {
        process.exitCode = 1
      }
    }
  }
} catch {
  process.exitCode = 1
}
