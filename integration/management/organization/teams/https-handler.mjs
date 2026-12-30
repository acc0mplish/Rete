import { incoming, origin as fixtureOrigin } from '../oidc-fixture.mjs'
import { deviceErrors } from '../scoped-devices/endpoint.mjs'
import { parseDeviceCommand } from '../scoped-devices/wire.mjs'

const path = '/synthetic/organization/teams'
const devicePath = '/synthetic/organization/devices'
const bodyLimit = 4096
const allowedHeaders = new Set([
  'host', 'connection', 'content-length', 'content-type', 'cookie', 'origin', 'referer',
  'accept', 'accept-encoding', 'accept-language', 'cache-control', 'pragma', 'priority',
  'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'sec-fetch-dest',
  'sec-fetch-mode', 'sec-fetch-site', 'user-agent',
])
const teamHeader = 'x-rete-team-action'
const deviceHeader = 'x-rete-device-action'
const errors = {
  400: 'invalid-team-request',
  401: 'organization-login-required',
  403: 'team-forbidden',
  409: 'team-roster-stale',
}

export function reply(res, status, body = { error: errors[status] }) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  }).end(JSON.stringify(body))
}

function matchesHeaders(fields, raw, distinct) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return false
  const entries = Object.entries(fields)
  return entries.length === raw.size && entries.every(([name, value]) => {
    if (!raw.has(name)) return false
    return distinct
      ? Array.isArray(value) && value.length === 1 && value[0] === raw.get(name)
      : value === raw.get(name)
  })
}

export function browserHeaders(req, actionHeader) {
  const { rawHeaders } = req
  if (!Array.isArray(rawHeaders) || rawHeaders.length % 2 !== 0 ||
      rawHeaders.length > (allowedHeaders.size + 1) * 2) return

  const raw = new Map()
  let length = 0
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const [name, value] = [rawHeaders[index], rawHeaders[index + 1]]
    if (typeof name !== 'string' || !/^[a-zA-Z-]{1,32}$/.test(name) ||
        typeof value !== 'string' || value.length > 2048 || /[^\x20-\x7e]/.test(value)) return
    const key = name.toLowerCase()
    length += name.length + value.length + 4
    if (length > 8192 || raw.has(key) || (!allowedHeaders.has(key) && key !== actionHeader)) return
    raw.set(key, value)
  }

  if (!matchesHeaders(req.headers, raw, false) ||
      !matchesHeaders(req.headersDistinct, raw, true)) return
  if (raw.has('cookie') && !/^__Host-rete-session=[A-Za-z0-9_-]{43}$/.test(raw.get('cookie'))) return
  if (raw.has('connection') && !/^(?:keep-alive|close)$/i.test(raw.get('connection'))) return
  return raw
}

export function sameOrigin(req, headers, origin, actionHeader, action) {
  const match = /^https:\/\/(127\.0\.0\.1:([1-9][0-9]{0,4}))$/.exec(origin)
  if (!match || match[0] !== origin || Number(match[2]) > 65535 ||
      headers.get('host') !== match[1] || req.socket?.encrypted !== true) return false

  const read = req.method === 'GET'
  if ((!read || headers.has('origin')) && headers.get('origin') !== origin) return false
  if (headers.has('referer') && !headers.get('referer').startsWith(origin + '/')) return false
  return headers.get('sec-fetch-site') === 'same-origin' &&
    headers.get('sec-fetch-mode') === 'cors' &&
    (!headers.has('sec-fetch-dest') || headers.get('sec-fetch-dest') === 'empty') &&
    headers.get(actionHeader) === action
}

export function bodyLength(method, headers) {
  const length = headers.get('content-length')
  if (method === 'GET') {
    if (!headers.has('content-type') && (length === undefined || length === '0')) return 0
    return
  }
  if (headers.get('content-type') === 'application/json' &&
      /^[1-9][0-9]{0,3}$/.test(length) && Number(length) <= bodyLimit) return Number(length)
}

export async function readBody(req, length) {
  const chunks = []
  let received = 0
  try {
    const stream = req.iterator ? req.iterator({ destroyOnReturn: false }) : req
    for await (const chunk of stream) {
      if (!Buffer.isBuffer(chunk)) return
      received += chunk.length
      if (received > length) return
      if (chunk.length) chunks.push(chunk)
    }
    if (received === length && req.complete !== false && !req.rawTrailers?.length) {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
        .decode(Buffer.concat(chunks, received))
    }
  } catch {
    return undefined
  }
}

export async function serveTeam(req, res, origin, endpoint) {
  if (req.url !== path || !['GET', 'POST'].includes(req.method)) return reply(res, 400)
  const headers = browserHeaders(req, teamHeader)
  if (!headers) return reply(res, 400)
  if (!sameOrigin(req, headers, origin, teamHeader, req.method === 'GET' ? 'read' : 'change')) {
    return reply(res, 403)
  }
  const length = bodyLength(req.method, headers)
  if (length === undefined) return reply(res, 400)
  const body = await readBody(req, length)
  if (body === undefined) return reply(res, 400)

  // The synthetic endpoint applies its own transport and session checks.
  const normalized = { origin: fixtureOrigin, host: new URL(fixtureOrigin).host }
  if (headers.has('cookie')) normalized.cookie = headers.get('cookie')
  if (req.method === 'POST') {
    normalized['content-type'] = headers.get('content-type')
    normalized['content-length'] = headers.get('content-length')
    normalized['x-rete-team-action'] = headers.get('x-rete-team-action')
  }

  let result
  try {
    result = await endpoint(incoming(req.method, path, normalized), body)
  } catch {
    return reply(res, 409)
  }
  if (result?.status === 200) return reply(res, 200, result.body)
  const status = result?.status
  return reply(res, Number.isInteger(status) && Object.hasOwn(errors, status) ? status : 409)
}

export async function serveDevices(req, res, origin, endpoint) {
  const reject = status => {
    res.setHeader('Connection', 'close')
    return reply(res, status, { error: deviceErrors[status] })
  }
  if (req.url !== devicePath || req.method !== 'POST') return reject(400)
  const headers = browserHeaders(req, deviceHeader)
  if (!headers) return reject(400)
  if (!sameOrigin(req, headers, origin, deviceHeader, 'review')) return reject(403)
  const length = bodyLength(req.method, headers)
  if (length === undefined) return reject(400)
  const body = await readBody(req, length)
  if (body === undefined || req.complete !== true) return reject(400)
  const command = parseDeviceCommand(body)
  if (!command) return reject(400)

  let result
  try {
    result = await endpoint(req, command)
  } catch {
    return reject(409)
  }
  if (result?.status === 200) return reply(res, 200, result.body)
  const status = result?.status
  if (Number.isInteger(status) && Object.hasOwn(deviceErrors, status)) {
    return reply(res, status, { error: deviceErrors[status] })
  }
  return reject(409)
}
