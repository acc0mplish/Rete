import { fail, hasDuplicateJsonKeys } from '../../registry/validation.mjs'
import { readCommand } from './roster-validation.mjs'

const path = '/synthetic/organization/teams'
const allowedHeaders = new Set([
  'origin', 'cookie', 'host', 'accept', 'content-length', 'content-type', 'x-rete-team-action',
])

function invalid() {
  fail(400, 'invalid-team-request')
}

function headerMap(entries) {
  const result = new Map()
  for (const [name, value] of entries) {
    if (typeof name !== 'string' || typeof value !== 'string' || /[\p{Cc}]/u.test(value)) invalid()
    const key = name.toLowerCase()
    if (result.has(key)) invalid()
    result.set(key, value)
  }
  return result
}

function headerObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
  return Object.entries(value)
}

function verifiedHeaders(req) {
  if (!Array.isArray(req.rawHeaders) || req.rawHeaders.length % 2 !== 0) invalid()
  const pairs = []
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    pairs.push([req.rawHeaders[index], req.rawHeaders[index + 1]])
  }
  const raw = headerMap(pairs)
  const joined = headerMap(headerObject(req.headers))
  const distinct = headerMap(headerObject(req.headersDistinct).map(([name, values]) => {
    if (!Array.isArray(values) || values.length !== 1) invalid()
    return [name, values[0]]
  }))
  if (raw.size !== joined.size || raw.size !== distinct.size) invalid()
  for (const [name, value] of raw) {
    if (joined.get(name) !== value || distinct.get(name) !== value) invalid()
  }
  if (raw.has('content-encoding') || raw.has('transfer-encoding')) invalid()
  for (const name of raw.keys()) {
    if (!allowedHeaders.has(name)) fail(403, 'team-forbidden')
  }
  // The authenticated console reads the lowercase cookie field.
  if (raw.has('cookie') && req.headers.cookie !== raw.get('cookie')) invalid()
  return raw
}

export function validateTeamRequest(req, rawBody, origin) {
  if (req?.url !== path || !['GET', 'POST'].includes(req.method)) invalid()
  if (req.socket?.encrypted !== true) fail(403, 'team-forbidden')
  const headers = verifiedHeaders(req)
  const expected = new URL(origin)
  if (expected.protocol !== 'https:' || expected.origin !== origin || headers.get('origin') !== origin ||
      (headers.has('host') && headers.get('host') !== expected.host)) fail(403, 'team-forbidden')

  if (typeof rawBody !== 'string' || rawBody.length > 4096) invalid()
  const bytes = Buffer.byteLength(rawBody)
  if (bytes > 4096 || (headers.has('content-length') && headers.get('content-length') !== String(bytes))) invalid()
  if (req.method === 'GET') {
    if (rawBody !== '' || headers.has('content-type') || headers.has('x-rete-team-action')) invalid()
    return
  }
  if (headers.get('x-rete-team-action') !== 'change') fail(403, 'team-forbidden')
  if (headers.get('content-type') !== 'application/json') invalid()
  return parseCommand(rawBody)
}

function parseCommand(rawBody) {
  let body
  try {
    body = JSON.parse(rawBody)
  } catch {
    invalid()
  }
  if (hasDuplicateJsonKeys(rawBody)) invalid()
  return readCommand(body)
}
