import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRegistry } from './registry.mjs'
import { createPolicyDelivery } from './registry/policy-delivery.mjs'
import { createPolicyRelease } from './registry/policy-release.mjs'
import { policyApply, policySource } from './registry/policy-review.mjs'

export const stale = { status: 409, code: 'stale-policy-release' }
export const forbidden = { status: 403, code: 'invalid-policy-proof' }
export const start = 10_000

export function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-policy-delivery-'))
  const path = join(directory, 'registry.sqlite')
  const members = ['owner', 'reviewer', 'alternate', 'viewer'].map(id => ({
    id, issuer: 'https://synthetic.invalid', subject: id,
    role: id === 'viewer' ? 'viewer' : 'admin', sites: ['site'],
  }))
  const [owner] = members
  const devices = ['pc1', 'pc2'].map((id, index) => ({
    id, name: id, generation: 7, site: 'site', fingerprint: String(index + 1).repeat(64),
  }))
  const config = {
    db: path, organization: { id: 'org', label: 'Fixture' },
    sites: [{ id: 'site', label: 'Fixture' }], devices, members,
  }
  const grants = new Map(members.map(member => [member.id, {
    member, source: policySource, organizationId: 'org', revision: 'fixture',
    issuedAt: start - 1, expiresAt: start + 200,
  }]))
  let time = start
  let registry
  let release
  let delivery
  function open() {
    registry = createRegistry(config)
    const options = { path, registry, organizationId: 'org', resolveGrant: ref => grants.get(ref), clock: () => time }
    release = createPolicyRelease(options)
    delivery = createPolicyDelivery(options)
  }
  function close() {
    delivery?.close()
    release?.close()
    registry?.close()
    delivery = release = registry = undefined
  }
  let db
  t.after(() => {
    try {
      db?.close()
      close()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
  open()
  db = new DatabaseSync(path)

  const target = () => ({ id: 'pc1', editVersion: registry.detail(owner, 'pc1').device.editVersion })
  const request = (version, action = 'deny', restoreFrom = null) =>
    release.request('owner', {
      source: policySource, apply: policyApply, version, notBefore: start, expiresAt: start + 100, restoreFrom,
      draft: { module: 'terminal', organization: action, group: null, device: null, targets: [target()] },
    })
  return {
    get delivery() { return delivery },
    db, grants, request,
    publish(version, action, restoreFrom) {
      const { digest } = request(version, action, restoreFrom)
      release.approve(digest, 'owner', 'reviewer')
      return release.publish(digest, 'owner', 'reviewer')
    },
    time(next) { time = next },
    move(group = 'New group') { registry.assign(owner, { targets: [target()], changes: { group } }) },
    restart() {
      close()
      open()
    },
    replaceDevice() {
      close()
      config.devices = [{ ...devices[0], generation: 8, fingerprint: '3'.repeat(64) }, devices[1]]
      open()
    },
    demoteReviewer() {
      close()
      config.members = members.map(member => member.id === 'reviewer' ? { ...member, role: 'viewer' } : member)
      open()
    },
  }
}
