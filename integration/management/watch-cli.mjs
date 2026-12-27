import { pathToFileURL } from 'node:url'
import {
  exactFields, parseServiceArgs, readServicePage, runServiceCli, validDevice,
} from './inventory-cli.mjs'
import { isOperationId } from './registry/receipts.mjs'

const rowFields = ['id', 'generation', 'operationId', 'state', 'startedAt',
  'expiresAt', 'finishedAt', 'sequence']
const watchDurationMs = 900_000
const attentionStates = ['expired', 'interrupted', 'cancelled']
const watchFilters = new Map([
  ['--state', ['state', ['waiting', 'received', ...attentionStates, 'attention']]],
])

export function parseArgs(args) {
  return parseServiceArgs(args, '/api/service/v1/report-watches', isOperationId, watchFilters)
}

function timestamp(value) {
  if (typeof value !== 'string' || value.length !== 24) return NaN
  const time = new Date(value)
  return Number.isFinite(time.getTime()) && time.toISOString() === value ? time.getTime() : NaN
}

function validRow(row) {
  if (!exactFields(row, rowFields) || !validDevice(row.id) ||
      !Number.isSafeInteger(row.generation) || row.generation < 1 ||
      !isOperationId(row.operationId)) return false

  const started = timestamp(row.startedAt)
  const expires = timestamp(row.expiresAt)
  if (expires - started !== watchDurationMs) return false
  if (row.state === 'waiting') return row.finishedAt === null && row.sequence === null

  const finished = timestamp(row.finishedAt)
  if (row.state === 'expired') return finished === expires && row.sequence === null
  if (!(finished >= started && finished < expires)) return false
  if (row.state === 'received') return Number.isSafeInteger(row.sequence) && row.sequence > 0
  return ['cancelled', 'interrupted'].includes(row.state) && row.sequence === null
}

export function readPage(response, { device, operationId, cursor, state } = {}) {
  const selectedStates = state === 'attention' ? attentionStates : [state]
  return readServicePage(response, cursor, operationId !== undefined, items =>
    items.every(row => validRow(row) &&
      (device === undefined || row.id === device) &&
      (operationId === undefined || row.operationId === operationId) &&
      (state === undefined || selectedStates.includes(row.state))) &&
    new Set(items.map(row => row.operationId)).size === items.length)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runServiceCli(parseArgs, readPage, 'report-watches-request-failed')
}
