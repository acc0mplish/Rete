import { revisionPattern } from './session-headers.mjs'

export const vaultPolicyPath = '/synthetic/organization/vault-policy'
export const vaultPolicyAction = 'vault-policy'
export const vaultPolicyBodyLimit = 4096
export const vaultPolicyAuditLimit = 50

const allowedHeaders = new Set([
  'host', 'connection', 'content-length', 'content-type', 'cookie', 'origin', 'referer',
  'accept', 'accept-encoding', 'accept-language', 'cache-control', 'pragma', 'priority',
  'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'sec-fetch-dest',
  'sec-fetch-mode', 'sec-fetch-site', 'user-agent',
  'x-rete-workspace-action', 'x-rete-session-revision',
])
const dutyFields = ['organizationId', 'principalId', 'scopeRevision', 'duty', 'directorySyncedAt']
const principals = new Map([['admin', 'admin'], ['roster', 'roster-admin'], ['devices', 'device-reader']])
export const vaultPolicyDirectoryMaxAge = 300_000
const policyFields = ['version', 'revision', 'onePassword', 'bitwarden']
const auditFields = ['revision', 'at', 'actor', 'onePassword', 'bitwarden']

export function vaultPolicyHeaders(req) {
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

export function vaultPolicyBodyLength(headers) {
  if (headers.get('content-type') !== 'application/json') return
  const length = headers.get('content-length')
  if (typeof length !== 'string' || !/^[1-9][0-9]{0,3}$/.test(length)) return
  const parsed = Number(length)
  return parsed <= vaultPolicyBodyLimit ? parsed : undefined
}

export function parseVaultPolicyCommand(source) {
  if (typeof source !== 'string' || source.length > vaultPolicyBodyLimit) return
  try {
    const value = JSON.parse(source)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return
    const keys = Object.keys(value)
    if (value.action === 'read') {
      if (keys.length !== 1 || keys[0] !== 'action') return
      return { action: 'read' }
    }
    if (value.action === 'save') {
      if (keys.length !== 4 ||
          !['action', 'revision', 'onePassword', 'bitwarden'].every(key => Object.hasOwn(value, key))) return
      const { revision, onePassword, bitwarden } = value
      if (!Number.isSafeInteger(revision) || revision < 1 ||
          typeof onePassword !== 'boolean' || typeof bitwarden !== 'boolean') return
      return { action: 'save', revision, onePassword, bitwarden }
    }
  } catch {
    return undefined
  }
}

export function canonicalVaultPolicyDuty(result) {
  if (result === null || typeof result !== 'object') return
  const keys = Reflect.ownKeys(result)
  if (keys.length !== dutyFields.length || dutyFields.some((key, index) => key !== keys[index])) return
  const entries = dutyFields.map(key => [key, Object.getOwnPropertyDescriptor(result, key)])
  if (entries.some(([, descriptor]) => !descriptor?.enumerable ||
      !Object.hasOwn(descriptor, 'value'))) return
  const duty = Object.fromEntries(entries.map(([key, descriptor]) => [key, descriptor.value]))
  const { organizationId, principalId, scopeRevision, duty: profile, directorySyncedAt } = duty
  if (organizationId !== 'synthetic-org' || typeof principalId !== 'string' ||
      principals.get(profile) !== principalId || typeof scopeRevision !== 'string' ||
      scopeRevision.length !== 32 || !revisionPattern.test(scopeRevision) ||
      !Number.isSafeInteger(directorySyncedAt) || directorySyncedAt <= 0 ||
      directorySyncedAt > Date.now()) return
  return duty
}

function exactFields(value, fields) {
  if (value === null || typeof value !== 'object') return
  const keys = Reflect.ownKeys(value)
  if (keys.length !== fields.length || fields.some((key, index) => key !== keys[index])) return
  const entries = fields.map(key => [key, Object.getOwnPropertyDescriptor(value, key)])
  if (entries.some(([, descriptor]) => !descriptor?.enumerable ||
      !Object.hasOwn(descriptor, 'value'))) return
  return Object.fromEntries(entries.map(([key, descriptor]) => [key, descriptor.value]))
}

export function vaultPolicyResponse(value) {
  try {
    const root = exactFields(value, ['policy', 'audit'])
    if (!root) return
    const policy = exactFields(root.policy, policyFields)
    if (!policy || policy.version !== 1 || !Number.isSafeInteger(policy.revision) ||
        policy.revision < 1 || typeof policy.onePassword !== 'boolean' ||
        typeof policy.bitwarden !== 'boolean') return
    if (!Array.isArray(root.audit) || root.audit.length > vaultPolicyAuditLimit) return
    const audit = []
    for (const item of root.audit) {
      const entry = exactFields(item, auditFields)
      if (!entry || !Number.isSafeInteger(entry.revision) || entry.revision < 1 ||
          !Number.isSafeInteger(entry.at) || entry.at <= 0 || typeof entry.actor !== 'string' ||
          entry.actor.length === 0 || typeof entry.onePassword !== 'boolean' ||
          typeof entry.bitwarden !== 'boolean') return
      audit.push({
        revision: entry.revision,
        at: entry.at,
        actor: entry.actor,
        onePassword: entry.onePassword,
        bitwarden: entry.bitwarden,
      })
    }
    return {
      policy: {
        version: 1,
        revision: policy.revision,
        onePassword: policy.onePassword,
        bitwarden: policy.bitwarden,
      },
      audit,
    }
  } catch {
    return undefined
  }
}
