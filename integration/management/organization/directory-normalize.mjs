import { fail, isDeviceId, isSiteId } from '../registry/validation.mjs'

const permissions = new Set([
  'member.read', 'member.assign', 'member.edit', 'device.read', 'session.run',
  'policy.release', 'request.approve', 'export', 'role.manage', 'report.manage',
])
const accountFields = [
  'organizationId', 'id', 'issuer', 'subject', 'label', 'role', 'source',
  'enabled', 'permissions', 'sites', 'groups',
]

export function invalidDirectory() {
  fail(400, 'invalid-organization-directory')
}

export function plainRecord(value) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).every(key => typeof key === 'string' &&
      Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))
}

export function exactRecord(value, fields) {
  return plainRecord(value) && Reflect.ownKeys(value).length === fields.length &&
    fields.every(field => Object.hasOwn(value, field))
}

export function nonempty(value) {
  return typeof value === 'string' && value.trim() !== ''
}

export function validTime(value) {
  return Number.isSafeInteger(value) && value > 0
}

export function fixtureArray(value) {
  if (!Array.isArray(value) || Reflect.ownKeys(value).length !== value.length + 1) {
    invalidDirectory()
  }
  const copy = []
  for (let index = 0; index < value.length; index++) {
    const entry = Object.getOwnPropertyDescriptor(value, index)
    if (!entry || !Object.hasOwn(entry, 'value')) invalidDirectory()
    copy.push(entry.value)
  }
  return copy
}

function uniqueList(value, valid) {
  const copy = fixtureArray(value)
  if (!copy.every(valid) || new Set(copy).size !== copy.length) invalidDirectory()
  return Object.freeze(copy)
}

export function normalizeAccount(account, organizationId) {
  if (!exactRecord(account, accountFields) || account.organizationId !== organizationId ||
      !isDeviceId(account.id) || !nonempty(account.issuer) || !nonempty(account.subject) ||
      !nonempty(account.label) || !['admin', 'viewer'].includes(account.role) ||
      !['oidc', 'ldap', 'local'].includes(account.source) ||
      typeof account.enabled !== 'boolean') invalidDirectory()
  return Object.freeze({
    ...account,
    permissions: uniqueList(account.permissions, permission => permissions.has(permission)),
    sites: uniqueList(account.sites, isSiteId),
    groups: uniqueList(account.groups, isDeviceId),
  })
}

export function normalizeLdap(mapping) {
  if (mapping === undefined) return null
  const fields = ['subjectAttribute', 'activeAttribute', 'rolesAttribute']
  if (!exactRecord(mapping, [...fields, 'permissionsByRole'])) invalidDirectory()
  const attributes = fields.map(field => mapping[field])
  if (!attributes.every(nonempty) || new Set(attributes).size !== fields.length ||
      !plainRecord(mapping.permissionsByRole)) invalidDirectory()

  const grants = new Map()
  for (const role of Reflect.ownKeys(mapping.permissionsByRole)) {
    if (!nonempty(role)) invalidDirectory()
    grants.set(role, uniqueList(mapping.permissionsByRole[role], permission =>
      permissions.has(permission)))
  }
  return { attributes, grants }
}

export function normalizeRecords(records, ldap) {
  const [subjectField, activeField, rolesField] = ldap?.attributes ?? ['subject', 'active']
  const fields = ldap ? ldap.attributes : [subjectField, activeField]
  const bySubject = new Map()
  for (const record of fixtureArray(records)) {
    if (!exactRecord(record, fields)) invalidDirectory()
    const subject = record[subjectField]
    const active = record[activeField]
    if (!nonempty(subject) || typeof active !== 'boolean' || bySubject.has(subject)) {
      invalidDirectory()
    }
    const grants = new Set()
    if (ldap) {
      for (const role of uniqueList(record[rolesField], nonempty)) {
        for (const permission of ldap.grants.get(role) ?? []) grants.add(permission)
      }
    }
    bySubject.set(subject, { active, grants })
  }
  return bySubject
}
