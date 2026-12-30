import { createHash } from 'node:crypto'
import { types } from 'node:util'
import { fail, isDeviceId } from '../../registry/validation.mjs'
import { nonempty, validPrincipal } from '../session.mjs'

const principalFields = [
  'organizationId', 'id', 'issuer', 'subject', 'label', 'role', 'source',
  'enabled', 'permissions', 'sites', 'groups', 'revision', 'syncedAt',
]
const denials = new WeakSet()

export function deny(status = 403) {
  try {
    fail(status, 'organization-role-denied')
  } catch (error) {
    denials.add(error)
    throw error
  }
}

export function protect(operation) {
  try {
    return operation()
  } catch (error) {
    // Only forward status from our own errors. Dependency failures stay generic.
    if (denials.has(error)) throw error
    deny()
  }
}

export function record(value, fields, status = 403, exact = true) {
  if (!value || typeof value !== 'object' || types.isProxy(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) deny(status)
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const keys = Reflect.ownKeys(descriptors)
  if ((exact && keys.length !== fields.length) || keys.some(key =>
    typeof key !== 'string' || !Object.hasOwn(descriptors[key], 'value')) ||
    fields.some(field => !Object.hasOwn(descriptors, field))) deny(status)
  return Object.fromEntries(keys.map(key => [key, descriptors[key].value]))
}

export function array(value) {
  if (types.isProxy(value) || !Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Array.prototype ||
      Reflect.ownKeys(value).length !== value.length + 1) deny()
  const copy = []
  for (let index = 0; index < value.length; index++) {
    const entry = Object.getOwnPropertyDescriptor(value, index)
    if (!entry || !Object.hasOwn(entry, 'value')) deny()
    copy.push(entry.value)
  }
  return Object.freeze(copy)
}

export function digest(values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}

export function targetKey({ organizationId, id, issuer, subject }, memberId = id) {
  return digest([organizationId, memberId, issuer, subject])
}

export function principal(value, organizationId) {
  const row = record(value, principalFields)
  for (const field of ['permissions', 'sites', 'groups']) row[field] = array(row[field])
  if (!validPrincipal(row, organizationId, Number.MAX_SAFE_INTEGER)) deny()
  return Object.freeze(row)
}

export function principalStamp(row) {
  return principalFields.map(field => row[field])
}

export function signedLogin(value, organizationId) {
  if (types.isPromise(value)) Promise.prototype.then.call(value, undefined, () => {})
  const login = record(value, ['organizationId', 'issuer', 'subject', 'sessionRevision', 'mfa'])
  if (login.organizationId !== organizationId || login.mfa !== true ||
      ![login.issuer, login.subject, login.sessionRevision].every(nonempty)) deny()
  return Object.freeze(login)
}

export function roleInput(value, organizationId, eligible, withdrawing) {
  const fields = ['organizationId', 'memberId']
  if (withdrawing) fields.push('revision', 'permission')
  const input = record(value, fields, 400)
  if (!isDeviceId(input.organizationId) || !isDeviceId(input.memberId) || (withdrawing &&
      (typeof input.revision !== 'string' || !/^[a-f0-9]{64}$/.test(input.revision) ||
       typeof input.permission !== 'string'))) deny(400)
  if (input.organizationId !== organizationId ||
      (withdrawing && !eligible.includes(input.permission))) deny()
  return Object.freeze(input)
}
