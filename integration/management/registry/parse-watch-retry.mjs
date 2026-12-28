import { isOperationId } from './receipts.mjs'
import { fail, isDeviceId } from './validation.mjs'

const bodyKeys = ['operationId', 'snapshotHash', 'asOf', 'targets']
const targetKeys = ['id', 'generation', 'watchId', 'state', 'status', 'lastSequence']
const states = ['expired', 'interrupted', 'cancelled']
const statuses = ['delayed', 'long-unreported', 'never-reported']
const invalid = () => fail(400, 'invalid-watch-batch')
const positiveInteger = value => Number.isSafeInteger(value) && value > 0

function hasKeys(value, keys) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function isTimestamp(value) {
  if (typeof value !== 'string' || value.length !== 24) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}

export function parseWatchRetry(parentOperationId, body) {
  if (!isOperationId(parentOperationId) || !hasKeys(body, bodyKeys) ||
      !isOperationId(body.operationId) || body.operationId === parentOperationId ||
      typeof body.snapshotHash !== 'string' || !/^[0-9a-f]{64}$/.test(body.snapshotHash) ||
      !isTimestamp(body.asOf) || !Array.isArray(body.targets) ||
      body.targets.length < 1 || body.targets.length > 100) invalid()

  const ids = new Set()
  for (const target of body.targets) {
    if (!hasKeys(target, targetKeys) || !isDeviceId(target.id) || ids.has(target.id) ||
        !positiveInteger(target.generation) || !isOperationId(target.watchId) ||
        !states.includes(target.state) || !statuses.includes(target.status) ||
        !(target.status === 'never-reported' ? target.lastSequence === null : positiveInteger(target.lastSequence))) {
      invalid()
    }
    ids.add(target.id)
  }
  return body
}
