import { fail } from '../../registry/validation.mjs'

const fields = ['organizationId', 'deviceId', 'action', 'dueAt']
const cookieName = '__Host-rete-session'

export function commandData(command) {
  if (!command || typeof command !== 'object' || Reflect.ownKeys(command).length !== fields.length) {
    fail(400, 'invalid_organization_job')
  }
  return Object.fromEntries(fields.map(key => {
    const property = Object.getOwnPropertyDescriptor(command, key)
    if (!property || !Object.hasOwn(property, 'value')) fail(400, 'invalid_organization_job')
    return [key, property.value]
  }))
}

export function jobLoginRequest(req) {
  const cookie = req?.headers?.cookie
  const distinct = req?.headersDistinct?.cookie
  const raw = req?.rawHeaders
  if (req?.socket?.encrypted !== true || typeof cookie !== 'string' ||
      (distinct !== undefined && (!Array.isArray(distinct) || distinct.length !== 1 || distinct[0] !== cookie)) ||
      (Array.isArray(raw) && raw.filter((value, index) =>
        index % 2 === 0 && value.toLowerCase() === 'cookie').length > 1)) {
    fail(401, 'organization_job_login_required')
  }
  const pairs = cookie.split(';').map(pair => pair.trim()).filter(pair =>
    pair.split('=', 1)[0].trim() === cookieName)
  if (pairs.length !== 1 || !/^__Host-rete-session=[A-Za-z0-9_-]{43}$/.test(pairs[0])) {
    fail(401, 'organization_job_login_required')
  }
  return { headers: { cookie: pairs[0] }, socket: { encrypted: true } }
}
