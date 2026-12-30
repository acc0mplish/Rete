import { randomUUID } from 'node:crypto'
import { fail, isDeviceId } from '../../registry/validation.mjs'
import { validPrincipal } from '../session.mjs'
import { checkTimes, readCatalog, readCommand, validLabel, validRevision } from './roster-validation.mjs'

function forbidden() {
  fail(403, 'team-forbidden')
}

function stale() {
  fail(409, 'team-roster-stale')
}

function holdsTeam(member, team) {
  return member.sites.includes(team.siteId) && member.groups.includes(team.groupId)
}

function inScope(actor, member) {
  return Array.isArray(member.sites) && Array.isArray(member.groups) &&
    member.sites.length > 0 && member.groups.length > 0 &&
    member.sites.every(site => actor.sites.includes(site)) &&
    member.groups.every(group => actor.groups.includes(group))
}

function mutable(actor, member) {
  return member.id !== actor.id && member.role === 'viewer'
}

function sameAccount(member, saved) {
  return member?.role === 'viewer' && member.issuer === saved.issuer &&
    member.subject === saved.subject && member.source === saved.source &&
    member.revision === saved.revision
}

// Compare current directory values rather than object identity. A trusted
// directory may return an equal copy for an unrelated member during review.
function memberKey(member) {
  try {
    return JSON.stringify([
      member?.organizationId, member?.id, member?.enabled, member?.role, member?.source,
      member?.issuer, member?.subject, member?.revision, member?.label, member?.syncedAt,
      member?.permissions, member?.sites, member?.groups,
    ])
  } catch {
    stale()
  }
}

export function createTeamRoster({ organizationId, orgConsole, directory, teams, clock }) {
  if (!isDeviceId(organizationId)) fail(400, 'invalid-organization')
  const catalog = readCatalog(teams)
  const overlays = new Map()
  const versions = new Map()
  const events = []

  function record(action, status) {
    if (events.length === 256) events.shift()
    events.push({ action, status })
  }

  function list() {
    try {
      const members = directory.list()
      if (Array.isArray(members)) return [...members]
    } catch {
      stale()
    }
    stale()
  }

  function cleanup(members) {
    for (const [id, saved] of overlays) {
      const member = members.get(id)
      if (!sameAccount(member, saved)) {
        overlays.delete(id)
        continue
      }
      if (saved.teamId !== null) {
        const team = catalog.get(saved.teamId)
        if (!team || !holdsTeam(member, team)) {
          overlays.set(id, { ...saved, teamId: null })
        }
      }
    }
  }

  function project(targets, allowedTeams) {
    return targets.map(member => {
      const eligibleTeamIds = allowedTeams.filter(team => holdsTeam(member, team)).map(team => team.id)
      const saved = overlays.get(member.id)
      return {
        id: member.id,
        label: member.label,
        alias: saved?.alias ?? null,
        teamId: eligibleTeamIds.includes(saved?.teamId) ? saved.teamId : null,
        eligibleTeamIds,
      }
    })
  }

  function snapshotVersion(scopeRevision, refs, rows, previous, rotate) {
    // Assignments outside this login's eligible teams must not affect its version.
    const stamp = JSON.stringify(rows.map(row => {
      const saved = overlays.get(row.id)
      return [saved?.aliasRevision ?? null, row.teamId,
        ...row.eligibleTeamIds.map(id => saved?.teamRevisions?.get(id) ?? null)]
    }))
    if (!rotate && previous?.stamp === stamp && previous.refs.length === refs.length &&
        refs.every((ref, index) => ref === previous.refs[index])) return previous.version
    const version = randomUUID()
    versions.delete(scopeRevision)
    if (versions.size >= 4096) versions.delete(versions.keys().next().value)
    versions.set(scopeRevision, { refs, stamp, version })
    return version
  }

  async function evaluate(session, command) {
    const before = list()
    const review = await orgConsole.review(session)
    const after = list()

    if (!review || typeof review !== 'object') stale()
    const { principalId, scopeRevision, checkedAt, directorySyncedAt } = review
    if (review.organizationId !== organizationId) forbidden()
    const now = clock()
    checkTimes(checkedAt, directorySyncedAt, now)
    if (!isDeviceId(principalId) || !validRevision(scopeRevision) ||
        !Array.isArray(review.rows) || review.rows.length > 200) stale()

    const members = new Map()
    for (const member of after) {
      if (member?.organizationId !== organizationId || member.enabled !== true) continue
      if (members.has(member.id)) stale()
      members.set(member.id, member)
    }
    const actor = members.get(principalId)
    if (!validPrincipal(actor, organizationId, checkedAt) || actor.role !== 'admin' ||
        actor.source !== 'oidc' || !actor.permissions.includes('member.read')) forbidden()
    let resolved
    try {
      resolved = directory.resolve({ issuer: actor.issuer, subject: actor.subject })
    } catch {
      forbidden()
    }
    if (memberKey(resolved) !== memberKey(actor)) forbidden()

    const scoped = member => member?.organizationId === organizationId &&
      member.enabled === true && inScope(actor, member)
    const prior = before.filter(scoped)
    const ids = new Set()
    const visible = review.rows.map(row => {
      if (!row || typeof row !== 'object') stale()
      const member = members.get(row.id)
      if (ids.has(row.id) || !validPrincipal(member, organizationId, checkedAt) ||
          !inScope(actor, member) || member.role !== row.role || member.label !== row.label ||
          !validLabel(member.label)) stale()
      ids.add(row.id)
      return member
    })
    const priorIds = new Set()
    if (!ids.has(principalId) || after.filter(scoped).length !== ids.size ||
        prior.length !== ids.size || prior.some(member => {
          if (priorIds.has(member.id) || !ids.has(member.id)) return true
          priorIds.add(member.id)
          return memberKey(members.get(member.id)) !== memberKey(member)
        }) ||
        directorySyncedAt !== Math.min(actor.syncedAt, ...visible.map(member => member.syncedAt))) stale()

    const canAssign = actor.permissions.includes('member.assign')
    const canEdit = actor.permissions.includes('member.edit')
    const allowedTeams = [...catalog.values()].filter(team => holdsTeam(actor, team))
    cleanup(members)
    const targets = visible.filter(member => mutable(actor, member) &&
      allowedTeams.some(team => holdsTeam(member, team)))
    let rows = project(targets, allowedTeams)
    const refs = [memberKey(actor), ...targets.map(memberKey)]
    let version = snapshotVersion(scopeRevision, refs, rows, versions.get(scopeRevision), false)
    if (command) {
      if (command.organizationId !== organizationId || command.principalId !== principalId) forbidden()
      if (command.scopeRevision !== scopeRevision) stale()
      const row = rows.find(entry => entry.id === command.memberId)
      const member = members.get(command.memberId)
      const assign = command.action === 'assign'
      if (!row || !member || !mutable(actor, member) || (assign ? !canAssign : !canEdit) ||
          (assign && command.teamId !== null && !row.eligibleTeamIds.includes(command.teamId))) forbidden()
      if (command.version !== version) stale()

      const { issuer, subject, source, revision } = member
      const saved = overlays.get(member.id) ?? {
        issuer, subject, source, revision, teamId: null, alias: null,
      }
      if (assign) {
        const teamRevisions = new Map(saved.teamRevisions)
        const revision = randomUUID()
        if (saved.teamId !== null) teamRevisions.set(saved.teamId, revision)
        if (command.teamId !== null) teamRevisions.set(command.teamId, revision)
        overlays.set(member.id, { ...saved, teamId: command.teamId, teamRevisions })
      } else {
        overlays.set(member.id, { ...saved, alias: command.alias, aliasRevision: randomUUID() })
      }
      rows = project(targets, allowedTeams)
      version = snapshotVersion(scopeRevision, refs, rows, null, true)
      record(command.action, 200)
    }
    return {
      organizationId, principalId, scopeRevision, version, checkedAt, directorySyncedAt, canAssign, canEdit,
      teams: allowedTeams.map(({ id, label }) => ({ id, label })),
      rows,
    }
  }

  return Object.freeze({
    read: session => evaluate(session),
    async change(session, input) {
      let command
      try {
        command = readCommand(input)
        return await evaluate(session, command)
      } catch (error) {
        const status = error?.status
        const knownStatus = [400, 401, 403, 409].includes(status)
        record(command?.action ?? 'invalid', knownStatus ? status : 409)
        if (!knownStatus) stale()
        throw error
      }
    },
    audit: () => events.map(event => ({ ...event })),
  })
}
