export function validMemberTeams(teams, memberIds, validId) {
  if (teams === undefined) return true
  if (!Array.isArray(teams) || teams.length > 100) return false
  const teamIds = new Set()
  for (const team of teams) {
    if (!team || typeof team !== 'object' || Array.isArray(team) ||
        Reflect.ownKeys(team).length !== 3 ||
        !['id', 'label', 'memberIds'].every(key => Object.hasOwn(team, key))) return false
    const { id, label, memberIds: assigned } = team
    if (!validId(id) || teamIds.has(id) || typeof label !== 'string' ||
        label.length < 1 || label.length > 80 || label !== label.trim() ||
        /\p{Cc}/u.test(label) || !Array.isArray(assigned)) return false
    teamIds.add(id)
    const seen = new Set()
    for (const memberId of assigned) {
      if (!validId(memberId) || !memberIds.has(memberId) || seen.has(memberId)) return false
      seen.add(memberId)
    }
  }
  return true
}

export function indexMemberTeams(teams = []) {
  const byId = new Map(teams.map(team => [team.id, team]))
  const membership = new Map()
  const catalog = [...byId.keys()].sort().map(id => {
    const { label, memberIds } = byId.get(id)
    for (const memberId of memberIds) {
      if (!membership.has(memberId)) membership.set(memberId, [])
      membership.get(memberId).push(id)
    }
    return { id, label }
  })
  return { catalog, membership, teamIds: new Set(byId.keys()) }
}
