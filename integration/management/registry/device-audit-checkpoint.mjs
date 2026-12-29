import { fail } from './validation.mjs'

export const initialAuditHead = '0'.repeat(64)
export const maxAuditRecords = 16_384

export function auditConflict() {
  fail(409, 'audit-conflict')
}

export function validateAuditCheckpoint(checkpoint) {
  if (checkpoint === null || typeof checkpoint !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(checkpoint)) ||
      Reflect.ownKeys(checkpoint).length !== 2 ||
      !Object.hasOwn(checkpoint, 'next') || !Object.hasOwn(checkpoint, 'head') ||
      !Number.isSafeInteger(checkpoint.next) || checkpoint.next < 1 ||
      typeof checkpoint.head !== 'string' || checkpoint.head.length !== 64 ||
      /[^0-9a-f]/.test(checkpoint.head)) {
    fail(400, 'invalid-audit')
  }
}
