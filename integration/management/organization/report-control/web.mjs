import { types } from 'node:util'
import { bodyLength, browserHeaders, readBody, reply, sameOrigin } from '../teams/https-handler.mjs'
import { parseReportCommand, reportObservation, validReportAction } from './wire.mjs'

const path = '/synthetic/organization/report-control'
const actionHeader = 'x-rete-report-action'
const denial = { error: 'report-control-denied' }
const statuses = new Set([400, 401, 403, 404, 409, 503])

function errorStatus(error) {
  if (!error || typeof error !== 'object' || types.isProxy(error)) return 503
  const status = Object.getOwnPropertyDescriptor(error, 'status')?.value
  return statuses.has(status) ? status : 503
}

export async function serveReportControl(req, res, origin, control) {
  const reject = status => {
    res.setHeader('Connection', 'close')
    return reply(res, status, denial)
  }
  if (req.url !== path || req.method !== 'POST') return reject(400)
  const headers = browserHeaders(req, actionHeader)
  const action = headers?.get(actionHeader)
  if (!validReportAction(action)) return reject(400)
  if (!sameOrigin(req, headers, origin, actionHeader, action)) return reject(403)
  const length = bodyLength(req.method, headers)
  if (length === undefined) return reject(400)
  const source = await readBody(req, length)
  if (req.complete !== true) return reject(400)
  const command = parseReportCommand(action, source)
  if (!command) return reject(400)
  const cookie = headers.get('cookie')
  if (!cookie) return reject(401)

  const request = { headers: { cookie }, socket: { encrypted: true } }
  let body
  try {
    const value = control(request, action, { ...command })
    if (types.isPromise(value)) {
      Promise.prototype.then.call(value, undefined, () => {})
      return reject(503)
    }
    body = reportObservation(action, command, value)
  } catch (error) {
    return reject(errorStatus(error))
  }
  return body ? reply(res, 200, body) : reject(503)
}
