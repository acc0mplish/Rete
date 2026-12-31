export const vaultPolicyVersion = 1
export const vaultPolicyInitialRevision = 1
export const vaultPolicyAuditLimit = 50
export const initialVaultPolicy = Object.freeze({
  version: vaultPolicyVersion,
  revision: vaultPolicyInitialRevision,
  onePassword: false,
  bitwarden: false,
})

function stale() {
  return Object.assign(new Error('vault-policy-stale'), { status: 409 })
}

function invalid() {
  return Object.assign(new Error('vault-policy-invalid'), { status: 503 })
}

function policySnapshot(policy) {
  return {
    version: policy.version,
    revision: policy.revision,
    onePassword: policy.onePassword,
    bitwarden: policy.bitwarden,
  }
}

function auditSnapshot(entry) {
  return {
    revision: entry.revision,
    at: entry.at,
    actor: entry.actor,
    onePassword: entry.onePassword,
    bitwarden: entry.bitwarden,
  }
}

export function createVaultPolicyStore(options = {}) {
  const clock = options.clock ?? Date.now
  if (typeof clock !== 'function') throw new TypeError('Invalid vault policy clock')
  let policy = policySnapshot(initialVaultPolicy)
  const audit = []

  function snapshot() {
    return { policy: policySnapshot(policy), audit: audit.map(auditSnapshot) }
  }

  return {
    read() {
      return snapshot()
    },
    save({ revision, onePassword, bitwarden, actor }) {
      if (!Number.isSafeInteger(revision) || revision < vaultPolicyInitialRevision ||
          typeof onePassword !== 'boolean' || typeof bitwarden !== 'boolean' ||
          typeof actor !== 'string' || actor.length === 0) throw invalid()
      if (revision !== policy.revision) throw stale()
      const at = clock()
      if (!Number.isSafeInteger(at) || at <= 0) throw invalid()
      const nextRevision = policy.revision + 1
      policy = {
        version: vaultPolicyVersion,
        revision: nextRevision,
        onePassword,
        bitwarden,
      }
      audit.push({
        revision: nextRevision,
        at,
        actor,
        onePassword,
        bitwarden,
      })
      if (audit.length > vaultPolicyAuditLimit) {
        audit.splice(0, audit.length - vaultPolicyAuditLimit)
      }
      return snapshot()
    },
  }
}
