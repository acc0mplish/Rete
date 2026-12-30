import { validateInstallerBootstrap } from './installer-trust.mjs'

const scope = ['id', 'organizationId', 'siteId', 'revision']
const identity = [...scope, 'generation', 'spkiSha256']
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const matches = (actual, expected, fields) =>
  actual != null && fields.every(field => actual[field] === expected[field])
const select = (source, fields) => Object.fromEntries(fields.map(field => [field, source[field]]))

const authorities = new WeakMap()
export function registrationAuthority(reader, registry, operator, id, inspect = false) {
  return authorities.get(reader)?.(registry, operator, id, inspect) ?? null
}

// Trusted callbacks are synchronous. Apply one device through the installation
// configuration writer and read the active binding back from the registry store.
export function createManagedRegistration({
  enrollmentRegistry, operator, readCandidate, readBootstrap, applyDevice, readInstallation, now = Date.now,
}) {
  const actorId = operator.id
  function authorized(id) {
    try {
      const raw = readCandidate(id)
      const candidate = select(raw, identity)
      const device = select(raw.device, ['id', 'name', 'site', 'generation', 'fingerprint'])
      if (candidate.id !== id || device.id !== id ||
          device.site !== candidate.siteId || device.generation !== candidate.generation ||
          !Number.isSafeInteger(device.generation) || device.generation < 1 ||
          !digest(candidate.revision) || !digest(candidate.spkiSha256) ||
          !digest(device.fingerprint) || device.fingerprint === candidate.spkiSha256) return null

      const checkedAt = now()
      const registry = enrollmentRegistry()
      const review = registry.enrollmentReview(operator, id)
      if (review?.state !== 'approved' || !matches(review, candidate, [...scope, 'spkiSha256'])) return null
      const status = registry.enrollmentCodeStatus(operator, id)
      const consumedAt = Date.parse(status?.consumedAt)
      if (status?.state !== 'consumed' || !matches(status, candidate, scope) ||
          !Number.isFinite(consumedAt) || !Number.isFinite(checkedAt) || consumedAt > checkedAt) return null

      return {
        ...select(candidate, identity),
        consumedAt, checkedAt, registry,
        attempt: select(status, ['verifiedAt', 'issuedAt', 'expiresAt', 'consumedAt']),
        device,
      }
    } catch {
      return null
    }
  }

  function guardedRead(id, binding, prior) {
    try {
      const check = previous => {
        const { source, trust, deviceSpki } = readBootstrap(id)
        const requested = binding && select(binding, [...identity, 'issuedAt', 'expiresAt'])
        const trusted = select(trust, [...identity, 'state', 'issuerSpki'])
        const candidate = authorized(id)
        if (!candidate || operator.id !== actorId) return null
        if (previous && (previous.source !== source || previous.registry !== candidate.registry ||
            candidate.checkedAt < previous.checkedAt || !matches(candidate, previous, identity) ||
            !matches(candidate.attempt, previous.attempt, Object.keys(previous.attempt)) ||
            !matches(candidate.device, previous.device, Object.keys(previous.device)))) return null
        // Completed installations remain readable after the issuance window closes.
        const at = binding ? candidate.checkedAt : candidate.consumedAt
        const signed = validateInstallerBootstrap(source, trusted, deviceSpki, at)
        if (!matches(signed, candidate, identity) || candidate.consumedAt < signed.issuedAt ||
            candidate.consumedAt >= signed.expiresAt ||
            (binding && !matches(requested, signed, [...identity, 'issuedAt', 'expiresAt']))) return null
        return { ...candidate, source }
      }
      const before = check(prior)
      if (!before) return null
      const row = readInstallation(id)
      const installed = row == null ? null : select(row, [...identity, 'fingerprint'])
      const candidate = check(before)
      if (!candidate) return null
      if (installed === null) return { candidate, active: null }
      if (installed.id !== id || installed.organizationId !== candidate.organizationId ||
          installed.siteId !== candidate.siteId || !Number.isSafeInteger(installed.generation) ||
          installed.generation < 1) return null
      if (installed.generation < candidate.generation) return { candidate, active: null }
      const expected = { ...select(candidate, identity), fingerprint: candidate.device.fingerprint }
      return matches(installed, expected, Object.keys(expected)) ? { candidate, active: expected } : null
    } catch {
      return null
    }
  }

  const adapter = {
    requestRegistration(binding) {
      if (!binding) return null
      const first = guardedRead(binding.id, binding)
      if (!first || first.active) return first?.active ?? null
      const { candidate } = first
      applyDevice({ ...candidate.device }, select(candidate, identity))
      return guardedRead(candidate.id, binding, candidate)?.active ?? null
    },
    readRegistration(id) {
      return guardedRead(id)?.active ?? null
    },
  }
  authorities.set(adapter.readRegistration, (registry, actor, id, inspect) => {
    if (actor.id !== actorId || operator.id !== actorId) return null
    const result = inspect ? guardedRead(id) : null
    const candidate = inspect ? result?.candidate : authorized(id)
    if (!candidate || registry !== candidate.registry) return null
    const authority = { ...select(candidate, identity), fingerprint: candidate.device.fingerprint, ...candidate.attempt }
    return inspect ? { active: result.active, authority } : authority
  })
  return adapter
}
