import { validateInstallerBootstrap } from './installer-trust.mjs'

const scope = ['organizationId', 'siteId', 'id', 'revision']
const identity = [...scope, 'spkiSha256', 'generation']
const packageFields = [...identity, 'issuedAt', 'expiresAt']
const codeTimes = ['verifiedAt', 'issuedAt', 'expiresAt']
const matches = (actual, expected, fields) =>
  actual != null && fields.every(field => actual[field] === expected[field])
const select = (source, fields) => Object.fromEntries(fields.map(field => [field, source[field]]))
const time = value => {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : NaN
}

async function currentBinding({ id, source, deviceSpki, readTrust }, now) {
  const binding = validateInstallerBootstrap(source, await readTrust(id), deviceSpki, now())
  return binding?.id === id ? binding : null
}

function approved({ registry, operator, id }, binding) {
  const review = registry.enrollmentReview(operator, id)
  return review?.state === 'approved' && matches(review, binding, [...scope, 'spkiSha256'])
}

function inWindow(binding, issuance, attemptedAt, now) {
  const verified = time(issuance.verifiedAt)
  const issued = time(issuance.issuedAt)
  const expires = time(issuance.expiresAt)
  return Number.isSafeInteger(attemptedAt) && verified <= issued && issued <= attemptedAt &&
    attemptedAt < expires && binding.issuedAt <= attemptedAt && attemptedAt < binding.expiresAt &&
    attemptedAt <= now
}

export function captureEnrollmentIntent(options, saveIntent) {
  const { issue, check, now = Date.now } = options
  let issuance
  return {
    async issue(...args) {
      const response = await issue(...args)
      issuance = response?.status === 200 && response.body
        ? select(response.body, [...scope, ...codeTimes]) : null
      return response
    },
    async check(request) {
      const binding = await currentBinding(options, now)
      const attemptedAt = now()
      if (!binding || !approved(options, binding) || !matches(issuance, binding, scope) ||
          !matches(request, binding, scope) || request.publicKey !== options.deviceSpki ||
          !inWindow(binding, issuance, attemptedAt, attemptedAt)) {
        throw new Error('Enrollment intent unavailable')
      }
      await saveIntent({
        binding: select(binding, packageFields),
        issuance: select(issuance, codeTimes),
        attemptedAt,
      })
      if (!matches(await currentBinding(options, now), binding, packageFields) ||
          !approved(options, binding) || !inWindow(binding, issuance, now(), now())) {
        throw new Error('Enrollment intent no longer current')
      }
      return check(request)
    },
  }
}

function confirmedConsumption({ registry, operator, id }, binding, intent, now) {
  if (!inWindow(binding, intent.issuance, intent.attemptedAt, now)) return NaN
  const status = registry.enrollmentCodeStatus(operator, id)
  const consumed = time(status.consumedAt)
  return status.state === 'consumed' && matches(status, binding, scope) &&
    matches(status, intent.issuance, codeTimes) && intent.attemptedAt <= consumed &&
    consumed <= now && consumed < binding.expiresAt && consumed < time(status.expiresAt)
    ? consumed : NaN
}

// Recovery observes durable evidence. It never starts enrollment or writes a report.
export async function resumeManagedEnrollment(options, intent) {
  const { operator, id, now = Date.now, readRegistration, reportRegistry } = options
  let reason = 'trust-unconfirmed'
  let consumed = null
  try {
    const saved = intent?.binding
    const binding = await currentBinding(options, now)
    if (!binding || !matches(saved, binding, packageFields) || !approved(options, binding)) {
      return { state: 'pending', reason, consumed }
    }

    reason = 'consumption-unconfirmed'
    const consumedAt = confirmedConsumption(options, binding, intent, now())
    if (!Number.isFinite(consumedAt)) return { state: 'pending', reason, consumed }
    consumed = true

    reason = 'registration-unconfirmed'
    const registration = await readRegistration(id)
    if (!matches(registration, binding, identity) ||
        typeof registration.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(registration.fingerprint)) {
      return { state: 'pending', reason, consumed }
    }

    reason = 'trust-unconfirmed'
    if (!matches(await currentBinding(options, now), binding, packageFields) || !approved(options, binding)) {
      return { state: 'pending', reason, consumed: null }
    }
    reason = 'consumption-unconfirmed'
    consumed = null
    if (confirmedConsumption(options, binding, intent, now()) !== consumedAt) {
      return { state: 'pending', reason, consumed }
    }
    consumed = true

    reason = 'first-report-unconfirmed'
    const receipt = reportRegistry().detail(operator, id, false, false, false, false, false, false, true)
      .device.firstReceipt
    const received = time(receipt?.receivedAt)
    if (receipt?.generation === binding.generation && receipt?.sequence === options.report.sequence &&
        consumedAt <= received && received <= now()) {
      return { state: 'completed', consumed, firstReceipt: select(receipt, ['generation', 'sequence', 'receivedAt']) }
    }
  } catch {
    // Surface only the stage. Adapter errors may contain request data.
  }
  return { state: 'pending', reason, consumed }
}
