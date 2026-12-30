import assert from 'node:assert/strict'
import { createOrganizationDirectory } from '../directory.mjs'
import { cookiePair, fixture as baseFixture } from '../oidc-fixture.mjs'

const signedMfa = ['pwd', 'mfa']
const grants = ['member.read', 'role.manage']
const issuerBases = new WeakMap()

export async function fixture(t) {
  if (!issuerBases.has(t)) issuerBases.set(t, baseFixture(t))
  const base = await issuerBases.get(t)
  const config = structuredClone(base.options.config)
  const organizationId = config.organization.id
  const issuer = config.oidc.issuer
  let now = 1_800_000_000_000
  let syncedAt = 0
  const clock = () => now
  const people = new Map([
    ['A', 'requester-a'], ['B', 'reviewer-b'], ['T', 'target-c'],
  ].map(([key, id]) => [key, {
    id, subject: id + '-subject', label: id, role: 'admin', sites: ['s1'],
    groups: ['group-1'], permissions: [...grants], active: true,
  }]))
  // Replacing one account must preserve the other signed sessions' revisions.
  const directories = new Map()
  const directory = {
    resolve(identity) { return directories.get(identity.subject)?.resolve(identity) ?? null },
    list() { return Object.freeze([...directories.values()].flatMap(entry => entry.list())) },
  }
  function sync() {
    const at = Math.max(now, syncedAt + 1)
    now = at
    syncedAt = at
    for (const { subject, active } of people.values()) {
      directories.get(subject).syncOidc({ organizationId, issuer, at, records: [{ subject, active }] })
    }
  }
  function build(changed) {
    config.members = [...people.values()].map(person => ({
      id: person.id, issuer, subject: person.subject, label: person.label,
      role: person.role, sites: [...person.sites],
    }))
    for (const person of changed) {
      const account = {
        organizationId, id: person.id, issuer, subject: person.subject, label: person.label,
        role: person.role, source: 'oidc', enabled: true,
        permissions: [...person.permissions], sites: [...person.sites], groups: [...person.groups],
      }
      directories.set(person.subject, createOrganizationDirectory({ organizationId, clock, accounts: [account] }))
    }
    sync()
  }
  build(people.values())
  async function signIn(handle, key, amr = signedMfa) {
    const person = people.get(key)
    const response = await base.login(handle, person.subject, amr)
    assert.equal(response.tokenIssued, true)
    assert.equal(response.status, 302)
    assert.equal(response.headers.location, '/')
    return cookiePair(response.headers['set-cookie'], '__Host-rete-session')
  }
  function update(key, patch) {
    const person = people.get(key)
    if (!person) throw new Error('unknown synthetic member')
    Object.assign(person, patch)
    if (Object.keys(patch).every(name => name === 'active')) sync()
    else build([person])
  }
  return {
    options: {
      config, directory, registry: base.options.registry, inventory: base.options.inventory, clock,
    },
    signIn, update, clock, issuer, list: () => directory.list(),
    tick: elapsed => { now += elapsed },
    sync,
    ids: Object.fromEntries([...people].map(([key, person]) => [key, person.id])),
    subjects: Object.fromEntries([...people].map(([key, person]) => [key, person.subject])),
  }
}
