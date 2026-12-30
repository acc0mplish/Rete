import assert from 'node:assert/strict'

const id = /^[A-Za-z0-9_-]{1,64}$/
const revision = /^[A-Za-z0-9_-]{1,128}$/

function keys(value, expected) {
  assert.deepEqual(Object.keys(value).sort(), expected.split(' ').sort())
}

function label(value, limit) {
  assert.ok(typeof value === 'string' && value !== '' && value === value.trim())
  assert.ok([...value].length <= limit)
  assert.ok(!/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(value))
}

function identities(rows, limit) {
  assert.ok(Array.isArray(rows) && rows.length <= limit)
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length)
  for (const row of rows) assert.match(row.id, id)
}

export function snapshot(response, now) {
  assert.equal(response.status, 200)
  const value = response.body
  keys(value, 'organizationId principalId scopeRevision version checkedAt directorySyncedAt canAssign canEdit teams rows')
  assert.match(value.organizationId, id)
  assert.match(value.principalId, id)
  assert.match(value.scopeRevision, revision)
  assert.match(value.version, revision)
  for (const time of [value.checkedAt, value.directorySyncedAt]) {
    assert.ok(Number.isSafeInteger(time) && time > 0 && time <= now && now - time <= 300_000)
  }
  assert.ok(value.directorySyncedAt <= value.checkedAt)
  assert.equal(typeof value.canAssign, 'boolean')
  assert.equal(typeof value.canEdit, 'boolean')
  identities(value.teams, 100)
  identities(value.rows, 200)
  const teams = new Set(value.teams.map(team => team.id))
  for (const team of value.teams) {
    keys(team, 'id label')
    label(team.label, 100)
  }
  for (const row of value.rows) {
    keys(row, 'id label alias teamId eligibleTeamIds')
    label(row.label, 100)
    if (row.alias !== null) label(row.alias, 60)
    assert.notEqual(row.id, value.principalId)
    assert.ok(Array.isArray(row.eligibleTeamIds) && row.eligibleTeamIds.length > 0)
    assert.equal(new Set(row.eligibleTeamIds).size, row.eligibleTeamIds.length)
    for (const teamId of row.eligibleTeamIds) assert.ok(teams.has(teamId))
    assert.ok(row.teamId === null || row.eligibleTeamIds.includes(row.teamId))
  }
  return value
}

export function denied(response, status, secrets = []) {
  assert.equal(response.status, status)
  keys(response.body, 'error')
  const error = response.body.error
  assert.ok(typeof error === 'string' && /^[a-z][a-z0-9_-]{0,127}$/.test(error))
  noLeaks(response, secrets)
  return error
}

export function noLeaks(value, secrets = []) {
  const serialized = JSON.stringify(value)
  for (const secret of ['__Host-rete-', 'synthetic-access-token', 'synthetic-secret', ...secrets]) {
    assert.ok(!serialized.includes(secret), 'synthetic credential or private value leaked')
  }
}
