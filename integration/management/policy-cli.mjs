import { pathToFileURL } from 'node:url'
import {
  exactFields, parseServiceArgs, readServicePage, runServiceCli, validDevice,
} from './inventory-cli.mjs'
import { policyChangeLabel } from './policy-change-label.mjs'
import { validPolicyObservation } from './registry/policy-observation.mjs'

const rowFields = ['id', 'generation', 'terminal', 'clipboard']
const changeRowFields = [...rowFields, 'change']
const evidenceFields = ['version', 'local', 'effective', 'receivedAt', 'different']
const modules = ['terminal', 'clipboard.text-image']
const comparisons = ['different', 'same', 'unknown']
const policyFilters = new Map([
  ['--module', ['module', modules]],
  ['--comparison', ['comparison', comparisons]],
  ['--change', ['change', value => policyChangeLabel('terminal', value) !== null]],
])

function validSelection(module, comparison, change) {
  if (change !== undefined) {
    return comparison === undefined && policyChangeLabel(module, change) !== null
  }
  if (module === undefined) return comparison === undefined
  return modules.includes(module) && comparisons.includes(comparison)
}

export function parseArgs(args) {
  const parsed = parseServiceArgs(args, '/api/service/v1/policy-evidence', undefined, policyFilters)
  if (!validSelection(parsed.module, parsed.comparison, parsed.change)) {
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

function validRow(row, fields) {
  return exactFields(row, fields) && validDevice(row.id) &&
    Number.isSafeInteger(row.generation) && row.generation > 0 &&
    validEvidence('terminal', row.terminal) &&
    validEvidence('clipboard.text-image', row.clipboard) &&
    (row.terminal === null || row.clipboard === null ||
      row.terminal.receivedAt === row.clipboard.receivedAt)
}

function matchesSelection(row, module, comparison, change, label) {
  if (module === undefined) return true
  const evidence = module === 'terminal' ? row.terminal : row.clipboard
  if (change !== undefined) {
    return row.change === label && (change === 'incomparable' || evidence !== null)
  }
  const state = evidence === null ? 'unknown' : evidence.different ? 'different' : 'same'
  return state === comparison
}

export async function readPage(response, device, cursor, module, comparison, change) {
  if (!validSelection(module, comparison, change)) throw new Error('invalid-response')
  const label = change === undefined ? null : policyChangeLabel(module, change)
  const fields = label === null ? rowFields : changeRowFields
  return readServicePage(response, cursor, device !== undefined, items =>
    items.every((row, index) => validRow(row, fields) &&
      (device === undefined || row.id === device) &&
      matchesSelection(row, module, comparison, change, label) &&
      (index === 0 || items[index - 1].id < row.id)))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runServiceCli(parseArgs,
    (response, { device, cursor, module, comparison, change }) =>
      readPage(response, device, cursor, module, comparison, change),
    'policy-evidence-request-failed')
}
