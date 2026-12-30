import { createHash } from 'node:crypto'
import { isDeviceId } from '../../../registry/validation.mjs'
import { validLabel, validRevision } from '../roster-validation.mjs'

export const maxOverlays = 10_000
export const maxPayload = 32_768
const maxTeams = 100
const digestPattern = /^[a-f0-9]{64}$/
const claims = ['issuer', 'subject', 'source', 'revision']
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function requireState(condition) {
  if (!condition) throw new Error('team-persistence-unavailable')
}

function digest(domain, parts) {
  const hash = createHash('sha256').update(domain + '\0')
  for (const value of parts) {
    requireState(typeof value === 'string')
    // UTF-16 code units preserve identity even for unpaired surrogates.
    const bytes = Buffer.from(value, 'utf16le')
    const length = Buffer.alloc(4)
    length.writeUInt32BE(bytes.length)
    hash.update(length).update(bytes)
  }
  return hash.digest('hex')
}

export function readAuthority(organizationId, members, catalog) {
  requireState(members instanceof Map && catalog instanceof Map && catalog.size <= maxTeams)
  const teams = new Map()
  for (const [id, team] of catalog) {
    requireState(isDeviceId(id) && team?.id === id &&
      isDeviceId(team.siteId) && isDeviceId(team.groupId))
    const { siteId, groupId } = team
    teams.set(id, { siteId, groupId,
      scope: digest('rete.team.scope.v1', [organizationId, id, siteId, groupId]) })
  }
  const accounts = new Map()
  for (const [id, member] of members) {
    if (member?.organizationId !== organizationId || member.id !== id ||
        member.enabled !== true || member.role !== 'viewer' || !isDeviceId(id)) continue
    const identity = Object.fromEntries(claims.map(key => [key, member[key]]))
    requireState(Object.values(identity).every(value => typeof value === 'string' && value.trim()) &&
      Array.isArray(member.sites) && Array.isArray(member.groups))
    const sites = new Set(member.sites)
    const groups = new Set(member.groups)
    const eligible = new Map()
    for (const [teamId, team] of teams) {
      if (sites.has(team.siteId) && groups.has(team.groupId)) eligible.set(teamId, team.scope)
    }
    const binding = digest('rete.team.account.v1', [organizationId, id, ...Object.values(identity)])
    accounts.set(id, { identity, binding, eligible })
  }
  const scopes = [...teams.values()].map(team => team.scope).sort()
  return { accounts, catalogDigest: digest('rete.team.catalog.v1', [organizationId, ...scopes]) }
}

export function catalogBinding(organizationId, generation, catalogDigest) {
  return digest('rete.team.catalog.binding.v1', [organizationId, String(generation), catalogDigest])
}

// Version 1 payload: [account digest, assignment, alias, alias revision, team revisions].
// Assignment is null or [team ID, scope digest]. Revision entries are sorted
// [team ID, scope digest, revision] tuples. Null preserves absent roster properties.
export function decodeOverlay(id, payload) {
  requireState(isDeviceId(id) && payload instanceof Uint8Array && payload.length <= maxPayload)
  const text = decoder.decode(payload)
  const row = JSON.parse(text)
  requireState(Array.isArray(row) && row.length === 5)
  const [binding, assignment, alias, aliasRevision, teamRevisions] = row
  const validDigest = value => typeof value === 'string' && digestPattern.test(value)
  const validPair = pair => isDeviceId(pair[0]) && validDigest(pair[1])
  requireState(validDigest(binding) &&
    (assignment === null || (Array.isArray(assignment) && assignment.length === 2 && validPair(assignment))) &&
    (alias === null || validLabel(alias, 60)) &&
    (aliasRevision === null || validRevision(aliasRevision)) &&
    (teamRevisions === null || (Array.isArray(teamRevisions) && teamRevisions.length <= maxTeams)))
  let previous = ''
  for (const entry of teamRevisions ?? []) {
    requireState(Array.isArray(entry) && entry.length === 3 && validPair(entry) &&
      validRevision(entry[2]) && entry[0] > previous)
    previous = entry[0]
  }
  requireState(JSON.stringify(row) === text)
  return { binding, assignment, alias, aliasRevision, teamRevisions }
}

export function restoreOverlay(saved, account) {
  if (!account || saved.binding !== account.binding) return { dirty: true }
  const { eligible, identity } = account
  const { assignment, alias, aliasRevision, teamRevisions } = saved
  const matches = ([id, scope]) => eligible.get(id) === scope
  const teamId = assignment && matches(assignment) ? assignment[0] : null
  const overlay = { ...identity, teamId, alias }
  if (aliasRevision !== null) overlay.aliasRevision = aliasRevision
  if (teamRevisions !== null) {
    overlay.teamRevisions = new Map(teamRevisions.filter(matches).map(([id, , revision]) => [id, revision]))
  }
  const dirty = (assignment !== null && teamId === null) ||
    (teamRevisions !== null && overlay.teamRevisions.size !== teamRevisions.length)
  return { overlay, dirty }
}

export function encodeOverlays(overlays, accounts) {
  requireState(overlays instanceof Map && overlays.size <= maxOverlays)
  const rows = []
  for (const [id, overlay] of overlays) {
    const account = accounts?.get(id)
    requireState(account && overlay && claims.every(key => overlay[key] === account.identity[key]))
    const { teamId, alias, aliasRevision, teamRevisions } = overlay
    const { eligible, binding } = account
    requireState((teamId === null || eligible.has(teamId)) &&
      (alias === null || validLabel(alias, 60)) &&
      (aliasRevision === undefined || validRevision(aliasRevision)) &&
      (teamRevisions === undefined || (teamRevisions instanceof Map && teamRevisions.size <= maxTeams)))
    const entries = []
    for (const [id, revision] of teamRevisions ?? []) {
      requireState(eligible.has(id) && validRevision(revision))
      entries.push([id, eligible.get(id), revision])
    }
    entries.sort(([left], [right]) => (left < right ? -1 : Number(left !== right)))
    const assignment = teamId === null ? null : [teamId, eligible.get(teamId)]
    const payload = Buffer.from(JSON.stringify([
      binding, assignment, alias, aliasRevision ?? null, teamRevisions === undefined ? null : entries,
    ]))
    requireState(payload.length <= maxPayload)
    rows.push([id, payload])
  }
  return rows
}
