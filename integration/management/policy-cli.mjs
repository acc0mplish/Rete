import { pathToFileURL } from 'node:url'
import {
  exactFields, parseServiceArgs, readServicePage, runServiceCli, validDevice,
} from './inventory-cli.mjs'
import { validPolicyObservation } from './registry/policy-observation.mjs'

const rowFields = ['id', 'generation', 'terminal', 'clipboard']
const evidenceFields = ['version', 'local', 'effective', 'receivedAt', 'different']
const policyFilters = new Map([
  ['--module', ['module', ['terminal', 'clipboard.text-image']]],
  ['--comparison', ['comparison', ['different', 'same', 'unknown']]],
])

export function parseArgs(args) {
  const parsed = parseServiceArgs(args, '/api/service/v1/policy-evidence', undefined, policyFilters)
  if ((parsed.module === undefined) !== (parsed.comparison === undefined)) {
    throw new Error('invalid-arguments')
  }
  return parsed
}

function validEvidence(module, evidence) {
  if (evidence === null) return true
  if (!exactFields(evidence, evidenceFields)) return false
  const { receivedAt, different, ...observation } = evidence
  if (typeof receivedAt !== 'string' || receivedAt.length !== 24) return false
  const time = new Date(receivedAt)
  return Number.isFinite(time.getTime()) && time.toISOString() === receivedAt &&
    validPolicyObservation({ [module]: observation }) &&
    different === (observation.local !== observation.effective)
}

function validRow(row) {
  return exactFields(row, rowFields) && validDevice(row.id) &&
    Number.isSafeInteger(row.generation) && row.generation > 0 &&
    validEvidence('terminal', row.terminal) &&
    validEvidence('clipboard.text-image', row.clipboard) &&
    (row.terminal === null || row.clipboard === null ||
      row.terminal.receivedAt === row.clipboard.receivedAt)
}

function matchesComparison(row, module, comparison) {
  if (module === undefined) return comparison === undefined
  if (module !== 'terminal' && module !== 'clipboard.text-image') return false
  const evidence = module === 'terminal' ? row.terminal : row.clipboard
  const state = evidence === null ? 'unknown' : evidence.different ? 'different' : 'same'
  return state === comparison
}

export function readPage(response, device, cursor, module, comparison) {
  return readServicePage(response, cursor, device !== undefined, items =>
    items.every((row, index) => validRow(row) &&
      (device === undefined || row.id === device) &&
      matchesComparison(row, module, comparison) &&
      (index === 0 || items[index - 1].id < row.id)))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runServiceCli(parseArgs,
    (response, { device, cursor, module, comparison }) =>
      readPage(response, device, cursor, module, comparison),
    'policy-evidence-request-failed')
}
