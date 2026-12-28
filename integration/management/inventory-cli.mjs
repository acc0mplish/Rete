import { readFile } from 'node:fs/promises'
import { request } from 'node:https'
import { isAbsolute } from 'node:path'
import { checkServerIdentity } from 'node:tls'
import { pathToFileURL } from 'node:url'
import { featureStatuses, validFeatureQuery } from './registry/features.mjs'
import { isDeviceId, validVersionTargets } from './registry/validation.mjs'
import { compareVersions } from './registry/versions.mjs'

const hostname = 'console.localhost'
const origin = `https://${hostname}:9443`
const options = new Set(['--origin', '--ca', '--device', '--cursor'])
const reportStatuses = ['suspended', 'never', 'reported']
const inventoryFilters = new Map([
  ['--version-state', ['versionState', ['below', 'met', 'unknown', 'unconfigured']]],
  ['--feature', ['feature', value => validFeatureQuery(value, null)]],
  ['--feature-status', ['featureStatus', featureStatuses]],
  ['--report-status', ['reportStatus', reportStatuses]],
])
const pageFields = ['total', 'items', 'nextCursor']
const rowFields = ['id', 'generation', 'os', 'version', 'lastReportAt',
  'reportSuspended', 'target', 'versionState']
const featureRowFields = [...rowFields, 'featureReport']
const featureReportFields = ['id', 'status']
const pageSize = 20
const maxResponseBytes = 64 * 1024
const timeoutMs = 5000

export const validDevice = value => isDeviceId(value) && !/\s/u.test(value)
const validCursor = value => typeof value === 'string' && value.length > 0 &&
  value.length <= 512 && !/[\p{Cc}\p{Cs}]/u.test(value)

export function parseServiceArgs(args, endpoint, validOperationId, filters = new Map()) {
  const values = new Map()
  for (let index = 0; index < args.length; index += 2) {
    const option = args[index]
    const value = args[index + 1]
    const allowed = options.has(option) || filters.has(option) ||
      (option === '--operation-id' && validOperationId)
    if (!allowed || values.has(option) || !value) {
      throw new Error('invalid-arguments')
    }
    values.set(option, value)
  }
  const ca = values.get('--ca')
  const device = values.get('--device')
  const cursor = values.get('--cursor')
  const operationId = values.get('--operation-id')
  if (values.get('--origin') !== origin || !ca || !isAbsolute(ca) ||
      (device !== undefined && !validDevice(device)) ||
      (cursor !== undefined && !validCursor(cursor)) ||
      (operationId !== undefined && !validOperationId(operationId))) {
    throw new Error('invalid-arguments')
  }
  const url = new URL(endpoint, origin)
  if (device !== undefined) url.searchParams.set('device', device)
  if (operationId !== undefined) url.searchParams.set('operationId', operationId)
  if (cursor !== undefined) url.searchParams.set('cursor', cursor)
  const selectedFilters = {}
  for (const [option, [field, allowed]] of filters) {
    if (!values.has(option)) continue
    const value = values.get(option)
    if (!(Array.isArray(allowed) ? allowed.includes(value) : allowed(value))) {
      throw new Error('invalid-arguments')
    }
    selectedFilters[field] = value
    url.searchParams.set(field, value)
  }
  return {
    ca, device, cursor, ...(validOperationId && { operationId }), ...selectedFilters,
    path: url.pathname + url.search,
  }
}

function validFeaturePair(feature, featureStatus) {
  return feature === undefined && featureStatus === undefined ||
    typeof feature === 'string' && typeof featureStatus === 'string' &&
    validFeatureQuery(feature, featureStatus)
}

export function parseArgs(args) {
  const parsed = parseServiceArgs(args, '/api/service/v1/inventory', undefined, inventoryFilters)
  if (!validFeaturePair(parsed.feature, parsed.featureStatus)) throw new Error('invalid-arguments')
  return parsed
}

export async function readToken(input) {
  if (input.isTTY) throw new Error('invalid-stdin')
  let bytes = Buffer.alloc(0)
  for await (const chunk of input) {
    if (chunk.length > 65 - bytes.length) throw new Error('invalid-stdin')
    bytes = Buffer.concat([bytes, chunk])
  }
  const line = bytes.toString('latin1')
  const token = line.endsWith('\n') ? line.slice(0, -1) : line
  if (token.length !== 64 || /[^0-9a-f]/u.test(token)) throw new Error('invalid-stdin')
  return token
}

export function exactFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key))
}

function validRow(row, feature, featureStatus) {
  if (!exactFields(row, feature === undefined ? rowFields : featureRowFields) || !validDevice(row.id) ||
      !Number.isSafeInteger(row.generation) || row.generation < 1 ||
      typeof row.reportSuspended !== 'boolean') return false
  if (feature !== undefined && (!exactFields(row.featureReport, featureReportFields) ||
      row.featureReport.id !== feature || row.featureReport.status !== featureStatus)) return false
  if (row.lastReportAt === null) {
    return row.os === 'unknown' && row.version === null && row.target === null &&
      row.versionState === 'unknown' && (feature === undefined || featureStatus === 'unknown')
  }
  if (!['windows', 'macos', 'linux'].includes(row.os) ||
      typeof row.lastReportAt !== 'string' || row.lastReportAt.length !== 24) return false
  const received = new Date(row.lastReportAt)
  if (!Number.isFinite(received.getTime()) || received.toISOString() !== row.lastReportAt) return false
  const validVersion = value => typeof value === 'string' && !/\s/u.test(value) &&
    validVersionTargets({ [row.os]: value })
  if (!validVersion(row.version)) return false
  if (row.target === null) return row.versionState === 'unconfigured'
  return validVersion(row.target) &&
    row.versionState === (compareVersions(row.version, row.target) < 0 ? 'below' : 'met')
}

function validPagination({ total, items, nextCursor }, single, cursor) {
  const count = items.length
  const more = nextCursor !== null
  if (!Number.isSafeInteger(total) || total < count || count > pageSize ||
      (more && !validCursor(nextCursor))) return false
  if (single && (total > 1 || count !== total)) return false
  if (cursor === undefined) {
    return count === Math.min(total, pageSize) && more === (total > pageSize)
  }
  // At least one full page precedes a continuation. Only the last page can be short.
  if (!count || total - count < pageSize) return false
  if (more) return count === pageSize && total > 2 * pageSize && nextCursor !== cursor
  return (total - count) % pageSize === 0
}

export async function readServicePage(response, cursor, single, validItems) {
  if (response.statusCode !== 200 ||
      !/^application\/json(?:\s*;|$)/i.test(response.headers['content-type'] ?? '') ||
      ![undefined, 'identity'].includes(response.headers['content-encoding'])) {
    throw new Error('invalid-response')
  }
  const chunks = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    if (size > maxResponseBytes) throw new Error('invalid-response')
    chunks.push(chunk)
  }
  let page
  try {
    page = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
  } catch {
    throw new Error('invalid-response')
  }
  if (!exactFields(page, pageFields) || !Array.isArray(page.items) ||
      !validPagination(page, single, cursor) || !validItems(page.items)) {
    throw new Error('invalid-response')
  }
  return page
}

function rowReportStatus(row) {
  if (row.reportSuspended) return 'suspended'
  return row.lastReportAt === null ? 'never' : 'reported'
}

export async function readPage(response, device, cursor, versionState, feature, featureStatus, reportStatus) {
  if (!validFeaturePair(feature, featureStatus) ||
      (reportStatus !== undefined && !reportStatuses.includes(reportStatus))) {
    throw new Error('invalid-response')
  }
  return readServicePage(response, cursor, device !== undefined, items =>
    items.every((row, index) => validRow(row, feature, featureStatus) &&
      (device === undefined || row.id === device) &&
      (versionState === undefined || row.versionState === versionState) &&
      (reportStatus === undefined || rowReportStatus(row) === reportStatus) &&
      (index === 0 || items[index - 1].id < row.id)))
}

function fetchPage(path, ca, token, readResponse) {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1',
      port: 9443,
      servername: hostname,
      checkServerIdentity: (_, certificate) => checkServerIdentity(hostname, certificate),
      ca,
      rejectUnauthorized: true,
      agent: false,
      method: 'GET',
      path,
      headers: { Host: `${hostname}:9443`, Accept: 'application/json' },
    }, response => {
      readResponse(response).then(resolve, error => {
        req.destroy()
        reject(error)
      })
    })
    const timer = setTimeout(() => req.destroy(new Error('request-timeout')), timeoutMs)
    req.on('error', reject)
    req.on('close', () => clearTimeout(timer))
    req.setHeader('Authorization', `Bearer ${token}`)
    req.end()
  })
}

export function serializePage(page, token) {
  const output = JSON.stringify(page)
  if (output.includes(token)) throw new Error('invalid-response')
  return output + '\n'
}

export async function runServiceCli(parse, readResponse, requestError) {
  let code = 'invalid-arguments'
  try {
    const args = parse(process.argv.slice(2))
    code = 'invalid-stdin'
    const token = await readToken(process.stdin)
    code = 'invalid-ca'
    const ca = await readFile(args.ca)
    code = requestError
    const page = await fetchPage(args.path, ca, token, response => readResponse(response, args))
    process.stdout.write(serializePage(page, token))
  } catch {
    process.stderr.write(code + '\n')
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runServiceCli(parseArgs,
    (response, { device, cursor, versionState, feature, featureStatus, reportStatus }) =>
      readPage(response, device, cursor, versionState, feature, featureStatus, reportStatus),
    'inventory-request-failed')
}
