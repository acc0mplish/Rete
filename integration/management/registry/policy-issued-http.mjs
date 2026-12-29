import { hasJsonType, headers, json, readJson, rejectRequest, target } from '../server/http.mjs'
import { requireIssuedFields } from './policy-issued.mjs'
import { fail } from './validation.mjs'

const base = '/local/policy-issued'
const flowRoute = /^\/local\/policy-issued\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|publish|deliver|acknowledge)$/
const invalid = 'invalid-policy-issued'

async function command(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    fail(415, 'unsupported-media-type')
  }
  try {
    // The existing reader's audit mode rejects duplicate keys at every depth.
    return await readJson(req, 32 * 1024, 'invalid-audit')
  } catch (error) {
    if (error.code === 'invalid-audit') fail(400, invalid)
    throw error
  }
}

// Mount only on an isolated local listener with its own trusted login provider.
export function createPolicyIssuedHttp({ issued, origin, authenticate }) {
  return async function handle(req, res) {
    const route = target(req)
    if (!route) return false
    const flow = flowRoute.exec(route.path)
    if (route.path !== base && !flow) return false

    headers(res)
    try {
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST')
        fail(405, 'method-not-allowed')
      }
      if (req.url.includes('?')) fail(400, invalid)
      if (req.headersDistinct.origin?.length !== 1 || req.headers.origin !== origin ||
          req.headers.authorization !== undefined) fail(403, 'invalid-policy-proof')

      const reference = authenticate(req)
      if (typeof reference !== 'string' || !reference || reference.length > 512) fail(401, 'unauthenticated')
      const body = await command(req)
      if (authenticate(req) !== reference) fail(409, 'stale-session')

      if (!flow) {
        json(res, 201, issued.request(reference, body))
        return true
      }
      const [, id, action] = flow
      if (action === 'approve' || action === 'publish') {
        requireIssuedFields(body, [])
        json(res, 200, issued[action](reference, id))
      } else if (action === 'deliver') {
        requireIssuedFields(body, ['deviceId'])
        json(res, 200, issued.deliver(reference, id, body.deviceId))
      } else {
        requireIssuedFields(body, ['deviceId', 'digest'])
        json(res, 200, issued.acknowledge(reference, id, body.deviceId, body.digest))
      }
    } catch (error) {
      const { status, code } = error ?? {}
      if (Number.isInteger(status) && status >= 400 && status <= 599 &&
          typeof code === 'string' && /^[a-z0-9-]+$/.test(code)) rejectRequest(res, status, code)
      else rejectRequest(res, 503, 'policy-release-unavailable')
    }
    return true
  }
}
