import { randomUUID } from 'node:crypto'
import { fail } from '../../../registry/validation.mjs'

export function forbidden() {
  fail(403, 'team-forbidden')
}

export function stale() {
  fail(409, 'team-roster-stale')
}

export function holdsTeam(member, team) {
  return member.sites.includes(team.siteId) && member.groups.includes(team.groupId)
}

export function inScope(actor, member) {
  return Array.isArray(member.sites) && Array.isArray(member.groups) &&
    member.sites.length > 0 && member.groups.length > 0 &&
    member.sites.every(site => actor.sites.includes(site)) &&
    member.groups.every(group => actor.groups.includes(group))
}

export function mutable(actor, member) {
  return member.id !== actor.id && member.role === 'viewer'
}

function sameAccount(member, saved) {
  return member?.role === 'viewer' && member.issuer === saved.issuer &&
    member.subject === saved.subject && member.source === saved.source &&
    member.revision === saved.revision
}

// Compare current directory values rather than object identity. A trusted
// directory may return an equal copy for an unrelated member during review.
export function memberKey(member) {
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

export function cleanup(overlays, members, catalog) {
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

export function project(overlays, targets, allowedTeams) {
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

export function applyCommand(overlays, member, command, assign) {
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
}
