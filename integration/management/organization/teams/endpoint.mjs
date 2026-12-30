import { validateTeamRequest } from './endpoint-guards.mjs'

const errors = Object.freeze({
  400: 'invalid-team-request',
  401: 'organization-login-required',
  403: 'team-forbidden',
  409: 'team-roster-stale',
})

export function createTeamEndpoint({ origin, orgConsole, roster }) {
  return async function teamEndpoint(req, rawBody = '') {
    try {
      const command = validateTeamRequest(req, rawBody, origin)
      const session = await orgConsole.open(req)
      let completed = false
      try {
        const body = command === undefined
          ? await roster.read(session)
          : await roster.change(session, command)
        completed = true
        return { status: 200, body }
      } finally {
        try {
          await orgConsole.close(session)
        } catch (error) {
          // A failed review can invalidate the session before close runs.
          // Keep the original failure; a successful operation reports close failures.
          if (completed) throw error
        }
      }
    } catch (error) {
      const status = Number.isInteger(error?.status) && Object.hasOwn(errors, error.status)
        ? error.status
        : 409
      return { status, body: { error: errors[status] } }
    }
  }
}
