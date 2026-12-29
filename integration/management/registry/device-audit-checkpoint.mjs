import { isProxy } from 'node:util/types'
import { fail } from './validation.mjs'

export const initialAuditHead = '0'.repeat(64)
export const maxAuditRecords = 16_384

export function auditConflict() {
  fail(409, 'audit-conflict')
}

export function isAuditHead(head) {
  return typeof head === 'string' && head.length === 64 && !/[^0-9a-f]/.test(head)
}

export function validateAuditCheckpoint(checkpoint) {
  if (checkpoint === null || typeof checkpoint !== 'object' || isProxy(checkpoint) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(checkpoint)) ||
      Reflect.ownKeys(checkpoint).length !== 2) {
    fail(400, 'invalid-audit')
  }
  const next = Object.getOwnPropertyDescriptor(checkpoint, 'next')
  const head = Object.getOwnPropertyDescriptor(checkpoint, 'head')
  if (!next?.enumerable || !Object.hasOwn(next, 'value') ||
      !head?.enumerable || !Object.hasOwn(head, 'value') ||
      !Number.isSafeInteger(next.value) || next.value < 1 || !isAuditHead(head.value)) {
    fail(400, 'invalid-audit')
  }
  return Object.freeze({ next: next.value, head: head.value })
}
