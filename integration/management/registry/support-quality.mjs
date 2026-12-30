import { fail } from './validation.mjs'

const codecs = new Set(['av1', 'h265', 'h264', 'av1High', 'riv'])
const fields = ['observedAt', 'rttMs', 'lossPermille', 'codec']
const integer = (value, max) => Number.isSafeInteger(value) && value >= 0 && value <= max

function project(sample) {
  if (!sample || typeof sample !== 'object') return
  const [observedAt, rttMs, lossPermille, codec] = fields.map(key =>
    Object.getOwnPropertyDescriptor(sample, key)?.value)
  if (integer(observedAt, Number.MAX_SAFE_INTEGER) && integer(rttMs, 60_000) &&
      integer(lossPermille, 1000) && codecs.has(codec)) {
    return { observedAt, rttMs, lossPermille, codec }
  }
}

export function createSessionQualityRead({ scope, evidence, clock, read, readQuality }) {
  function check(operator, id, quality) {
    const result = evidence.transact(() => {
      const session = scope.requireOperator(operator, id)
      const state = read(session)
      if (state.stop !== null || state.grantRevoked) fail(409, 'session-stopping')
      const time = clock()
      if (time.unavailable || time.rollback) return [503, 'clock-unavailable']
      if (time.effective >= session.grant.expiresAt) return [409, 'grant-expired']
      if (quality && (quality.observedAt > time.wall || time.effective - quality.observedAt > 15_000)) {
        return [409, 'quality-outside-window']
      }
    })
    if (result) fail(...result)
  }

  return async (operator, id) => {
    check(operator, id)
    let quality
    try {
      if (typeof readQuality === 'function') quality = project(await readQuality(id))
    } catch {
      // Source errors may contain private details.
    }
    check(operator, id, quality)
    if (!quality) fail(503, 'quality-unavailable')
    return quality
  }
}
