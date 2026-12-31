import { fail, hasDuplicateJsonKeys, isDeviceId } from '../../registry/validation.mjs'
import { bodyLength, readBody, reply } from '../teams/https-handler.mjs'

const root = '/organization/recovery'
const prefix = root + '/'
const routes = new Set(['request', 'approve', 'deliver', 'confirm', 'cancel', 'status', 'login'])
const handlePattern = /^[A-Za-z0-9_-]{1,128}$/
const responseKeys = Object.freeze(['handle', 'requestedAt', 'approvedAt', 'expiresAt', 'confirmed'])
const statusStates = new Set(['none', 'pending', 'approved', 'delivered', 'confirmed', 'cancelled', 'expired'])
const allowedHeaders = new Set([
  'host', 'connection', 'content-length', 'content-type', 'cookie', 'origin', 'referer',
  'accept', 'accept-encoding', 'accept-language', 'cache-control', 'pragma', 'priority',
  'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'sec-fetch-dest',
  'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-user', 'upgrade-insecure-requests',
  'user-agent',
])
const errors = Object.freeze({
  400: 'invalid-recovery-request',
  401: 'organization-login-required',
  403: 'recovery-denied',
  405: 'method-not-allowed',
  409: 'recovery-conflict',
  410: 'recovery-expired',
  413: 'recovery-request-too-large',
  415: 'unsupported-recovery-media-type',
  503: 'recovery-unavailable',
})

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
}

function exactKeys(value, keys) {
  return plainObject(value) && Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key))
}

function validHandle(value) {
  return typeof value === 'string' && handlePattern.test(value)
}

function validTime(value) {
  return Number.isSafeInteger(value) && value > 0
}

function validResponseValue(key, value) {
  if (key === 'handle') return validHandle(value)
  if (key === 'confirmed') return typeof value === 'boolean'
  return validTime(value)
}

function related(url) {
  if (url === root || url.startsWith(prefix)) return true
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(url)
  if (!scheme) return false
  const slash = url.indexOf('/', scheme[0].length)
  if (slash < 0) return false
  const path = url.slice(slash)
  return path === root || path.startsWith(prefix) || path.startsWith(root + '?') ||
    path.startsWith(root + '#')
}

function originAuthority(origin) {
  if (typeof origin !== 'string' || origin.length > 256) return
  let url
  try {
    url = new URL(origin)
  } catch {
    return
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' ||
      url.search || url.hash || url.origin !== origin) return
  return Object.freeze({ origin, host: url.host })
}

function requestHeaders(req) {
  const { rawHeaders, headers, headersDistinct } = req ?? {}
  if (!Array.isArray(rawHeaders) || rawHeaders.length % 2 !== 0 ||
      rawHeaders.length > allowedHeaders.size * 2 || !headers || !headersDistinct ||
      typeof headers !== 'object' || typeof headersDistinct !== 'object') return

  const raw = new Map()
  let size = 0
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]
    const value = rawHeaders[index + 1]
    if (typeof name !== 'string' || !/^[A-Za-z-]{1,32}$/.test(name) ||
        typeof value !== 'string' || value.length > 2048 || /[^\x20-\x7e]/.test(value)) return
    const key = name.toLowerCase()
    size += name.length + value.length + 4
    if (size > 8192 || raw.has(key) || !allowedHeaders.has(key) ||
        !Object.hasOwn(headers, key) || headers[key] !== value ||
        !Object.hasOwn(headersDistinct, key) || !Array.isArray(headersDistinct[key]) ||
        headersDistinct[key].length !== 1 || headersDistinct[key][0] !== value) return
    raw.set(key, value)
  }
  if (Object.keys(headers).length !== raw.size || Object.keys(headersDistinct).length !== raw.size) return
  if (raw.has('connection') && !/^(?:keep-alive|close)$/i.test(raw.get('connection'))) return
  if (raw.has('sec-fetch-user') && raw.get('sec-fetch-user') !== '?1') return
  if (raw.has('upgrade-insecure-requests') && raw.get('upgrade-insecure-requests') !== '1') return
  return raw
}

function topLevelNavigation(req, headers, authority) {
  if (req?.socket?.encrypted !== true) return false
  if (headers.get('host') !== authority.host) return false
  if (headers.get('sec-fetch-site') !== 'same-origin' || headers.get('sec-fetch-mode') !== 'navigate' ||
      headers.get('sec-fetch-dest') !== 'document') return false
  const origin = headers.get('origin')
  if (origin !== undefined && origin !== authority.origin) return false
  const referer = headers.get('referer')
  return referer === undefined || referer.startsWith(authority.origin + '/')
}

function sameOrigin(req, headers, authority) {
  if (req?.socket?.encrypted !== true) return false
  if (headers.get('host') !== authority.host || headers.get('origin') !== authority.origin) return false
  if (headers.get('sec-fetch-site') !== 'same-origin' || headers.get('sec-fetch-mode') !== 'cors') {
    return false
  }
  if (headers.has('sec-fetch-dest') && headers.get('sec-fetch-dest') !== 'empty') return false
  const referer = headers.get('referer')
  return referer === undefined || referer.startsWith(authority.origin + '/')
}

function requestBody(action, body) {
  if (action === 'login' || action === 'status') return exactKeys(body, [])
  if (action === 'request') {
    return exactKeys(body, ['targetId', 'reason']) && isDeviceId(body.targetId) &&
      typeof body.reason === 'string' && body.reason.length <= 256 &&
      body.reason.trim().length > 0
  }
  return exactKeys(body, ['handle']) && validHandle(body.handle)
}

function canonicalResponse(action, result) {
  if (result === undefined) return action === 'cancel' ? {} : undefined
  if (!plainObject(result)) return undefined

  if (action === 'status') {
    if (!Object.hasOwn(result, 'state')) return undefined
    const state = result.state
    return typeof state === 'string' && statusStates.has(state) ? { state } : undefined
  }

  const output = {}
  for (const key of responseKeys) {
    if (!Object.hasOwn(result, key)) continue
    const value = result[key]
    if (!validResponseValue(key, value)) return undefined
    output[key] = value
  }
  if (action === 'request' && !['handle', 'requestedAt', 'expiresAt'].every(key => Object.hasOwn(output, key))) {
    return undefined
  }
  if (action === 'approve' && !['handle', 'approvedAt', 'expiresAt'].every(key => Object.hasOwn(output, key))) {
    return undefined
  }
  if (action === 'deliver' && !['handle', 'expiresAt'].every(key => Object.hasOwn(output, key))) {
    return undefined
  }
  if (action === 'confirm' && output.confirmed !== true) return undefined
  return output
}

function failureStatus(error) {
  try {
    const status = error?.status
    return Number.isInteger(status) && status !== 405 && Object.hasOwn(errors, status) ? status : 503
  } catch {
    return 503
  }
}

function reject(res, status, allow = 'POST') {
  if (res.destroyed || res.headersSent) return
  if (status === 405) res.setHeader('Allow', allow)
  res.setHeader('Connection', 'close')
  reply(res, status, { error: errors[status] ?? errors[503] })
}

export function createRecoveryHandler({ recovery, origin, loginFresh } = {}) {
  const authority = originAuthority(origin)
  let validRecovery = recovery !== null && typeof recovery === 'object'
  if (validRecovery) {
    try {
      validRecovery = ['request', 'approve', 'deliver', 'confirm', 'cancel']
        .every(name => typeof recovery[name] === 'function')
    } catch {
      validRecovery = false
    }
  }
  if (!authority || !validRecovery || typeof loginFresh !== 'function') {
    fail(400, 'invalid-recovery-handler')
  }

  async function invoke(action, run) {
    let result
    try {
      result = await run()
    } catch (error) {
      return { failure: failureStatus(error) }
    }
    let body
    try {
      body = canonicalResponse(action, result)
    } catch {
      return { failure: 503 }
    }
    return body === undefined ? { failure: 503 } : { body }
  }

  async function login(req, res) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    try {
      await loginFresh(req, res)
    } catch {
      if (!res.headersSent) reject(res, 503)
      else if (!(res.writableEnded || res.writableFinished)) res.destroy?.()
      return
    }
    if (res.destroyed || res.headersSent || res.writableEnded || res.writableFinished) return
    res.writeHead(204).end()
  }

  return async function recoveryHandler(req, res) {
    let url
    try {
      url = req?.url
    } catch {
      return false
    }
    if (typeof url !== 'string' || !related(url)) return false

    try {
      const action = url.startsWith(prefix) ? url.slice(prefix.length) : ''
      if (!routes.has(action)) {
        reject(res, 400)
        return true
      }
      if (req.method === 'GET' && action === 'login') {
        if (url !== root + '/login') {
          reject(res, 400)
          return true
        }
        const headers = requestHeaders(req)
        if (!headers) {
          reject(res, 400)
          return true
        }
        if (!topLevelNavigation(req, headers, authority)) {
          reject(res, 403)
          return true
        }
        const length = bodyLength('GET', headers)
        if (length === undefined) {
          reject(res, 400)
          return true
        }
        const source = await readBody(req, length)
        if (source === undefined || req.complete !== true) {
          reject(res, 400)
          return true
        }
        await login(req, res)
        return true
      }
      if (req.method !== 'POST') {
        reject(res, 405, action === 'login' ? 'GET, POST' : 'POST')
        return true
      }
      const headers = requestHeaders(req)
      if (!headers) {
        reject(res, 400)
        return true
      }
      if (!sameOrigin(req, headers, authority)) {
        reject(res, 403)
        return true
      }
      const length = bodyLength('POST', headers)
      if (length === undefined) {
        reject(res, 400)
        return true
      }
      const source = await readBody(req, length)
      if (source === undefined || req.complete !== true) {
        reject(res, 400)
        return true
      }
      let body
      try {
        if (hasDuplicateJsonKeys(source)) {
          reject(res, 400)
          return true
        }
        body = JSON.parse(source)
      } catch {
        reject(res, 400)
        return true
      }
      if (!requestBody(action, body)) {
        reject(res, 400)
        return true
      }

      if (action === 'login') {
        await login(req, res)
        return true
      }

      // The original encrypted request reaches the signed-session adapter unchanged.
      const outcome = await invoke(action, () => {
        if (action === 'request') return recovery.request(req, body.targetId, body.reason)
        if (action === 'approve') return recovery.approve(req, body.handle)
        if (action === 'deliver') return recovery.deliver(req, body.handle)
        if (action === 'confirm') return recovery.confirm(req, body.handle)
        if (action === 'status') {
          if (typeof recovery.status !== 'function') {
            throw Object.assign(new Error('recovery-unavailable'), { status: 503 })
          }
          return recovery.status(req)
        }
        return recovery.cancel(req, body.handle)
      })
      if (outcome.failure !== undefined) {
        reject(res, outcome.failure)
        return true
      }
      if (!res.destroyed && !res.headersSent) reply(res, 200, outcome.body)
      return true
    } catch (error) {
      try {
        if (!res.headersSent) reject(res, failureStatus(error))
        else if (!(res.writableEnded || res.writableFinished)) res.destroy?.()
      } catch {
        // The request was already claimed; never surface response details.
      }
      return true
    }
  }
}
