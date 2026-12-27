import { isOperationId } from './receipts.mjs'
import { fail, isDeviceId } from './validation.mjs'

const claimFields = ['action', 'id', 'generation', 'requestId', 'sequence']
const startFields = [...claimFields, 'operationId', 'attempt']
const positiveInteger = value => Number.isSafeInteger(value) && value > 0

export function validateReportLease(body) {
  if (body === null || typeof body !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(body)) ||
      !Object.hasOwn(body, 'action')) fail(400, 'invalid-report-lease')

  const starting = body.action === 'start'
  const fields = starting ? startFields : claimFields
  if ((!starting && body.action !== 'claim') || Reflect.ownKeys(body).length !== fields.length ||
      !fields.every(key => Object.hasOwn(body, key)) || !isDeviceId(body.id) ||
      !positiveInteger(body.generation) || !isOperationId(body.requestId) || !positiveInteger(body.sequence) ||
      (starting && (!isOperationId(body.operationId) || !positiveInteger(body.attempt) || body.attempt > 3))) {
    fail(400, 'invalid-report-lease')
  }
}
