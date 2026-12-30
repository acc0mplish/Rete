import { randomUUID } from 'node:crypto'
import { fail, isDeviceId } from '../../registry/validation.mjs'
import { validPrincipal } from '../session.mjs'
import { checkTimes, readCatalog, readCommand, validLabel, validRevision } from './roster-validation.mjs'

import {
  applyCommand, cleanup, forbidden, holdsTeam, inScope, memberKey, mutable, project, stale,
} from './storage/roster-helpers.mjs'

const storageUnavailable = Symbol()

function storageCall(operation) {
  try {
    return operation()
  } catch {
    throw storageUnavailable
  }
}

export function createTeamRoster({ organizationId, orgConsole, directory, teams, clock, persistence }) {
  if (!isDeviceId(organizationId)) fail(400, 'invalid-organization')
  const catalog = readCatalog(teams)
  const persistent = persistence !== undefined
  const volatileOverlays = new Map()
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

  function snapshotVersion(overlays, refs, rows, previous) {
    // Assignments outside this login's eligible teams must not affect its version.
    const stamp = JSON.stringify(rows.map(row => {
      const saved = overlays.get(row.id)
      return [row.alias, saved?.aliasRevision ?? null, row.teamId,
        ...row.eligibleTeamIds.map(id => saved?.teamRevisions?.get(id) ?? null)]
    }))
    if (previous?.stamp === stamp && previous.refs.length === refs.length &&
        refs.every((ref, index) => ref === previous.refs[index])) return previous
    return { refs, stamp, version: randomUUID() }
  }

  function rememberVersion(scopeRevision, snapshot) {
    if (versions.get(scopeRevision) === snapshot) return
    versions.delete(scopeRevision)
    if (versions.size >= 4096) versions.delete(versions.keys().next().value)
    versions.set(scopeRevision, snapshot)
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

    // Cleanup interprets missing accounts as removals, even outside the actor's scope.
    for (const member of members.values()) {
      if (!validPrincipal(member, organizationId, checkedAt)) stale()
    }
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
    const targets = visible.filter(member => mutable(actor, member) &&
      allowedTeams.some(team => holdsTeam(member, team)))
    const assign = command?.action === 'assign'
    function authorizeCommand() {
      if (!command) return
      if (command.organizationId !== organizationId || command.principalId !== principalId) forbidden()
      if (command.scopeRevision !== scopeRevision) stale()
      const member = targets.find(target => target.id === command.memberId)
      if (!member || (assign ? !canAssign : !canEdit) ||
          (assign && command.teamId !== null && !allowedTeams.some(team =>
            team.id === command.teamId && holdsTeam(member, team)))) forbidden()
      return member
    }

    const authorizedMember = persistent ? authorizeCommand() : undefined
    if (!persistent) cleanup(volatileOverlays, members, catalog)
    const saved = persistent && storageCall(() => {
      if (persistence?.organizationId !== organizationId) throw storageUnavailable
      return persistence.load(members, catalog)
    })
    const overlays = persistent ? new Map(saved.overlays) : volatileOverlays
    let rows = project(overlays, targets, allowedTeams)
    const refs = [memberKey(actor), ...targets.map(memberKey)]
    let snapshot = snapshotVersion(overlays, refs, rows, versions.get(scopeRevision))
    if (!persistent) rememberVersion(scopeRevision, snapshot)
    let event = null
    if (command) {
      const member = persistent ? authorizedMember : authorizeCommand()
      if (command.version !== snapshot.version) stale()
      applyCommand(overlays, member, command, assign)
      rows = project(overlays, targets, allowedTeams)
      snapshot = snapshotVersion(overlays, refs, rows)
      event = { action: command.action, status: 200 }
    }
    if (persistent && (saved.dirty || event)) {
      storageCall(() => persistence.commit(saved.revision, overlays, event))
    }
    rememberVersion(scopeRevision, snapshot)
    if (event) record(event.action, event.status)
    const { version } = snapshot
    return {
      organizationId, principalId, scopeRevision, version, checkedAt, directorySyncedAt, canAssign, canEdit,
      teams: allowedTeams.map(({ id, label }) => ({ id, label })),
      rows,
    }
  }

  return Object.freeze({
    async read(session) {
      try {
        return await evaluate(session)
      } catch (error) {
        if (error === storageUnavailable) stale()
        throw error
      }
    },
    async change(session, input) {
      let command
      try {
        command = readCommand(input)
        return await evaluate(session, command)
      } catch (error) {
        if (error === storageUnavailable) stale()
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
