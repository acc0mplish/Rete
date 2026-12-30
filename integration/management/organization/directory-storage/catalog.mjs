import { createHash } from 'node:crypto'
import { createOrganizationDirectory } from '../directory.mjs'
import {
  exactRecord, fixtureArray, invalidDirectory, nonempty, normalizeAccount, normalizeLdap,
  normalizeRecords, validTime,
} from '../directory-normalize.mjs'

export const maxAge = 300_000

export function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function requireState(condition) {
  if (!condition) throw new Error('organization-directory-storage-invalid')
}

function permissionMask(account, grants) {
  return account.permissions.reduce((mask, permission, index) =>
    grants.has(permission) ? mask | (1 << index) : mask, 0)
}

export function readCatalog(options) {
  const fields = ['organizationId', 'accounts', 'clock']
  if (!exactRecord(options, fields) && !exactRecord(options, [...fields, 'ldapMapping'])) {
    invalidDirectory()
  }
  const { organizationId, clock, ldapMapping } = options
  // Reuse directory validation for organization IDs and conflicting bindings.
  createOrganizationDirectory({ ...options, clock: () => 1 })
  if (typeof clock !== 'function') invalidDirectory()
  const ldap = normalizeLdap(ldapMapping)
  const accounts = fixtureArray(options.accounts).map(input => normalizeAccount(input, organizationId))
  const providers = new Map()
  const bindings = new Map()
  for (const account of accounts) {
    if (!bindings.has(account.issuer)) bindings.set(account.issuer, new Map())
    bindings.get(account.issuer).set(account.subject, account)
    if (account.source === 'local') continue
    if (!providers.has(account.issuer)) {
      providers.set(account.issuer, { source: account.source, index: providers.size, accounts: new Map() })
    }
    const fullMask = (1 << account.permissions.length) - 1
    const roleMasks = account.source === 'ldap' && ldap
      ? [...ldap.grants.values()].map(grants => permissionMask(account, new Set(grants)))
      : []
    providers.get(account.issuer).accounts.set(account.id, { account, fullMask, roleMasks })
  }
  const normalizedAccounts = accounts.map(account => [
    account.id, account.issuer, account.subject, account.label, account.role, account.source,
    account.enabled, account.permissions, account.sites, account.groups,
  ])
  const mapping = ldap && [ldap.attributes, [...ldap.grants].sort(([left], [right]) =>
    left < right ? -1 : Number(left !== right))]
  const binding = digest(['rete.directory.catalog.v1', organizationId, normalizedAccounts, mapping])
  return { organizationId, clock, ldap, accounts, providers, bindings, binding }
}

export function readBatch(catalog, snapshots, batch, source, now) {
  const field = source === 'oidc' ? 'records' : 'entries'
  if (!exactRecord(batch, ['organizationId', 'issuer', 'at', field]) ||
      batch.organizationId !== catalog.organizationId || !nonempty(batch.issuer) ||
      !validTime(batch.at)) invalidDirectory()
  const { issuer, at } = batch
  const provider = catalog.providers.get(issuer)
  requireState(provider?.source === source && (source !== 'ldap' || catalog.ldap))
  requireState(at <= now && now - at <= maxAge && at > snapshots[provider.index][0])
  const records = normalizeRecords(batch[field], source === 'ldap' ? catalog.ldap : null)
  const subjects = catalog.bindings.get(issuer)
  for (const subject of records.keys()) {
    const account = subjects.get(subject)
    requireState(!account || account.source === source)
  }

  const rows = []
  for (const { account, fullMask } of provider.accounts.values()) {
    const record = records.get(account.subject)
    if (account.enabled && record?.active) {
      rows.push([account.id, source === 'oidc' ? fullMask : permissionMask(account, record.grants)])
    }
  }
  return { index: provider.index, snapshot: [at, rows] }
}

export function validateSnapshots(catalog, snapshots, generation, observedAt) {
  requireState(Array.isArray(snapshots) && snapshots.length === catalog.providers.size)
  let syncedProviders = 0
  for (const provider of catalog.providers.values()) {
    const snapshot = snapshots[provider.index]
    requireState(Array.isArray(snapshot) && snapshot.length === 2)
    const [at, rows] = snapshot
    requireState((at === 0 || (validTime(at) && at <= observedAt)) &&
      Array.isArray(rows) && rows.length <= provider.accounts.size &&
      (at !== 0 || rows.length === 0) &&
      (provider.source !== 'ldap' || catalog.ldap || at === 0))
    if (at !== 0) syncedProviders++
    const seen = new Set()
    for (const row of rows) {
      requireState(Array.isArray(row) && row.length === 2)
      const [id, mask] = row
      const entry = provider.accounts.get(id)
      requireState(entry?.account.enabled && !seen.has(id) &&
        Number.isInteger(mask) && mask >= 0 && mask <= entry.fullMask)
      seen.add(id)
      if (provider.source === 'oidc') {
        requireState(mask === entry.fullMask)
      } else {
        const possible = entry.roleMasks.reduce((union, roleMask) =>
          (roleMask & mask) === roleMask ? union | roleMask : union, 0)
        requireState(possible === mask)
      }
    }
  }
  requireState(syncedProviders <= generation && (generation === 0 || syncedProviders > 0))
}
