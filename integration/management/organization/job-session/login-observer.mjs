// Keep the request and its bearer outside the capability's lexical scope.
export function createLoginObserver(session, readSession) {
  return Object.freeze(() => {
    const current = readSession(session)
    if (!current) return null
    const { issuer, subject, id, role, sites } = current.member
    return Object.freeze({
      revision: current.revision,
      member: Object.freeze({ issuer, subject, id, role, sites: Object.freeze([...(sites ?? [])]) }),
    })
  })
}
