import { DatabaseSync } from 'node:sqlite'
import { openStoredDirectory } from '../directory-storage/index.mjs'
import { createDirectoryRefresh } from '../directory-storage/refresh.mjs'

const start = 1_800_000_000_000
const timeoutMs = 500
const organizationId = 'synthetic-ldap'
const issuer = 'ldap-test'

function invalidScenario() {
  throw new TypeError('invalid-ldap-scenario')
}

export function createScenario(db, read) {
  if (!(db instanceof DatabaseSync) || typeof read !== 'function') invalidScenario()
  let now = start
  const clock = () => now
  const options = Object.freeze({
    organizationId,
    clock,
    accounts: Object.freeze([Object.freeze({
      organizationId,
      id: 'viewer',
      issuer,
      subject: 'synthetic-viewer-01',
      label: 'Synthetic LDAP viewer',
      role: 'viewer',
      source: 'ldap',
      enabled: true,
      permissions: Object.freeze(['device.read', 'export']),
      sites: Object.freeze([]),
      groups: Object.freeze([]),
    })]),
    ldapMapping: Object.freeze({
      subjectAttribute: 'subject',
      activeAttribute: 'enabled',
      rolesAttribute: 'roles',
      permissionsByRole: Object.freeze({
        reader: Object.freeze(['device.read']),
        exporter: Object.freeze(['export']),
      }),
    }),
  })
  const directory = openStoredDirectory(db, options, { initialize: true })
  const provider = Object.freeze({
    issuer,
    source: 'ldap',
    async read(signal) {
      const entries = await read(signal)
      return { organizationId, issuer, at: clock(), entries }
    },
  })
  const refresh = createDirectoryRefresh({
    directory, organizationId, providers: [provider], clock, timeoutMs,
  })
  function advance(ms) {
    if (!Number.isSafeInteger(ms) || ms < 0 || !Number.isSafeInteger(now + ms)) {
      invalidScenario()
    }
    now += ms
  }
  return Object.freeze({ directory, refresh, clock, advance, options })
}
