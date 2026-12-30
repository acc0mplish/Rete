export const sessionPath = '/synthetic/organization/session'
export const launchName = '__Secure-rete-launch'
export const sessionName = '__Host-rete-session'
export const tokenPattern = /^[A-Za-z0-9_-]{43}$/
export const revisionPattern = /^[a-f0-9]{32}$/

const allowedHeaders = new Set([
  'host', 'connection', 'content-length', 'cookie', 'origin', 'referer',
  'accept', 'accept-encoding', 'accept-language', 'cache-control', 'pragma', 'priority',
  'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'sec-fetch-dest',
  'sec-fetch-mode', 'sec-fetch-site', 'user-agent',
  'x-rete-workspace-action', 'x-rete-session-revision',
])

export function sessionHeaders(req) {
  const { rawHeaders, headers, headersDistinct } = req
  if (!Array.isArray(rawHeaders) || rawHeaders.length % 2 !== 0 ||
      rawHeaders.length > allowedHeaders.size * 2 || !headers || !headersDistinct ||
      Object.keys(headers).length !== rawHeaders.length / 2 ||
      Object.keys(headersDistinct).length !== rawHeaders.length / 2) return

  const raw = new Map()
  let size = 0
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]
    const value = rawHeaders[index + 1]
    if (typeof name !== 'string' || !/^[a-zA-Z-]{1,32}$/.test(name) ||
        typeof value !== 'string' || value.length > 2048 || /[^\x20-\x7e]/.test(value)) return
    const key = name.toLowerCase()
    const distinct = headersDistinct[key]
    size += name.length + value.length + 4
    if (size > 8192 || raw.has(key) || !allowedHeaders.has(key) ||
        !Object.hasOwn(headers, key) || headers[key] !== value ||
        !Object.hasOwn(headersDistinct, key) || !Array.isArray(distinct) ||
        distinct.length !== 1 || distinct[0] !== value) return
    raw.set(key, value)
  }
  if (raw.has('connection') && !/^(?:keep-alive|close)$/i.test(raw.get('connection'))) return
  return raw
}

export function sameWorkspaceOrigin(req, headers, origin) {
  const authority = /^https:\/\/(127\.0\.0\.1:([1-9][0-9]{0,4}))$/.exec(origin)
  return authority !== null && authority[0] === origin && Number(authority[2]) <= 65535 &&
    req.socket?.encrypted === true && headers.get('host') === authority[1] &&
    headers.get('origin') === origin && headers.get('sec-fetch-site') === 'same-origin' &&
    headers.get('sec-fetch-mode') === 'cors' &&
    (!headers.has('sec-fetch-dest') || headers.get('sec-fetch-dest') === 'empty') &&
    (!headers.has('referer') || headers.get('referer').startsWith(origin + '/'))
}

export function workspaceCookies(header) {
  const cookies = new Map()
  if (header === undefined) return cookies
  for (const pair of header.split(/; */)) {
    const separator = pair.indexOf('=')
    const name = pair.slice(0, separator)
    const value = pair.slice(separator + 1)
    if (separator === -1 || (name !== launchName && name !== sessionName) ||
        cookies.has(name) || !tokenPattern.test(value)) return
    cookies.set(name, value)
  }
  return cookies
}

export async function hasEmptyBody(req, headers) {
  if (headers.has('content-length') && headers.get('content-length') !== '0') return false
  try {
    const stream = req.iterator ? req.iterator({ destroyOnReturn: false }) : req
    for await (const chunk of stream) {
      if (!Buffer.isBuffer(chunk) || chunk.length !== 0) return false
    }
    return req.complete === true && !req.rawTrailers?.length
  } catch {
    return false
  }
}
