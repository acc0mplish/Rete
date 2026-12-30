import { fail, isDeviceId } from '../../registry/validation.mjs'
import { exactRecord, fixtureArray } from '../directory-normalize.mjs'
import { validTime } from '../session.mjs'

const unsafeText = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u
const revisionPattern = /^[A-Za-z0-9_-]{1,128}$/

export function validRevision(value) {
  return typeof value === 'string' && revisionPattern.test(value)
}

export function validLabel(value, limit = 100) {
  return typeof value === 'string' && value !== '' && value === value.trim() &&
    value.length <= limit * 2 && !unsafeText.test(value) && [...value].length <= limit
}

export function readCatalog(teams) {
  if (!Array.isArray(teams) || teams.length > 100) fail(400, 'invalid-team-catalog')
  const catalog = new Map()
  for (const team of fixtureArray(teams)) {
    if (!exactRecord(team, ['id', 'label', 'siteId', 'groupId']) ||
        !isDeviceId(team.id) || !validLabel(team.label) ||
        !isDeviceId(team.siteId) || !isDeviceId(team.groupId) || catalog.has(team.id)) {
      fail(400, 'invalid-team-catalog')
    }
    catalog.set(team.id, Object.freeze({ ...team }))
  }
  return catalog
}

export function readCommand(command) {
  const fields = ['organizationId', 'principalId', 'scopeRevision', 'version', 'memberId', 'action']
  const assign = exactRecord(command, [...fields, 'teamId']) && command.action === 'assign'
  const edit = exactRecord(command, [...fields, 'alias']) && command.action === 'edit'
  if ((!assign && !edit) || !isDeviceId(command.organizationId) ||
      !isDeviceId(command.principalId) || !isDeviceId(command.memberId) ||
      !validRevision(command.scopeRevision) || !validRevision(command.version) ||
      (assign && command.teamId !== null && !isDeviceId(command.teamId)) ||
      (edit && command.alias !== null && !validLabel(command.alias, 60))) {
    fail(400, 'invalid-team-command')
  }
  return Object.freeze({ ...command })
}

export function checkTimes(checkedAt, syncedAt, now) {
  if (![checkedAt, syncedAt, now].every(validTime) ||
      syncedAt > checkedAt || checkedAt > now || now - syncedAt > 300_000) {
    fail(409, 'directory-stale')
  }
}
