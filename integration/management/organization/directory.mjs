import { randomUUID } from 'node:crypto'
import { fail, isDeviceId } from '../registry/validation.mjs'
import {
  exactRecord, fixtureArray, invalidDirectory, nonempty, normalizeAccount,
  normalizeLdap, normalizeRecords, plainRecord, validTime,
} from './directory-normalize.mjs'

const maxSyncAge = 5 * 60 * 1000

export function createOrganizationDirectory(options) {
  const fields = ['organizationId', 'accounts', 'clock']
  if (!exactRecord(options, fields) && !exactRecord(options, [...fields, 'ldapMapping'])) {
    invalidDirectory()
  }
  const { organizationId, accounts, ldapMapping, clock } = options
  if (!isDeviceId(organizationId) || typeof clock !== 'function') invalidDirectory()
  const ldap = normalizeLdap(ldapMapping)
  const createdAt = clock()
  if (!validTime(createdAt)) invalidDirectory()
  const issuers = new Map()
  const providers = new Map()
  const ids = new Set()

  for (const input of fixtureArray(accounts)) {
    const account = normalizeAccount(input, organizationId)
    const { issuer, subject, source, id } = account
    if (!issuers.has(issuer)) issuers.set(issuer, new Map())
    const subjects = issuers.get(issuer)
    if (ids.has(id) || subjects.has(subject)) invalidDirectory()
    ids.add(id)
    if (source !== 'local') {
      const provider = providers.get(issuer)
      if (provider && provider.source !== source) invalidDirectory()
      if (!provider) providers.set(issuer, { source, at: 0 })
    }
    const current = source === 'local' && account.enabled
      ? Object.freeze({ ...account, revision: randomUUID(), syncedAt: createdAt })
      : null
    subjects.set(subject, { account, current })
  }

  function resolve(identity) {
    if (!plainRecord(identity) || !Object.hasOwn(identity, 'issuer') ||
        !Object.hasOwn(identity, 'subject')) return null
    return issuers.get(identity.issuer)?.get(identity.subject)?.current ?? null
  }

  function list() {
    const active = []
    for (const subjects of issuers.values()) {
      for (const { current } of subjects.values()) {
        if (current) active.push(current)
      }
    }
    return Object.freeze(active)
  }

  function sync(batch, source, dataField) {
    if (!exactRecord(batch, ['organizationId', 'issuer', 'at', dataField]) ||
        batch.organizationId !== organizationId || !nonempty(batch.issuer) ||
        !validTime(batch.at)) invalidDirectory()
    const { issuer, at } = batch
    const provider = providers.get(issuer)
    if (provider?.source !== source || (source === 'ldap' && !ldap)) {
      fail(403, 'organization-directory-provider-denied')
    }
    const records = normalizeRecords(batch[dataField], source === 'ldap' ? ldap : null)
    const now = clock()
    if (!validTime(now) || at > now || now - at > maxSyncAge || at <= provider.at) {
      fail(409, 'organization-directory-sync-time')
    }
    const subjects = issuers.get(issuer)
    for (const subject of records.keys()) {
      const entry = subjects.get(subject)
      if (entry && entry.account.source !== source) {
        fail(403, 'organization-directory-provider-denied')
      }
    }

    const updates = []
    for (const [subject, entry] of subjects) {
      const { account, current } = entry
      if (account.source !== source) continue
      const record = records.get(subject)
      if (!account.enabled || !record?.active) {
        updates.push([entry, null])
        continue
      }
      const permissions = source === 'ldap'
        ? Object.freeze(account.permissions.filter(permission => record.grants.has(permission)))
        : account.permissions
      const unchanged = current && current.permissions.length === permissions.length &&
        permissions.every((permission, index) => current.permissions[index] === permission)
      updates.push([entry, Object.freeze({
        ...account,
        permissions,
        revision: unchanged ? current.revision : randomUUID(),
        syncedAt: at,
      })])
    }

    for (const [entry, current] of updates) entry.current = current
    provider.at = at
  }

  return Object.freeze({
    resolve,
    list,
    syncOidc: batch => sync(batch, 'oidc', 'records'),
    syncLdap: batch => sync(batch, 'ldap', 'entries'),
  })
}
