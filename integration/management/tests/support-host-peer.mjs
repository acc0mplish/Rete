const fixed = { input: [1, 0], transfer: [82, 101, 116, 101] }
const samples = new Map()
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
let binding
let revoked = false
let transferCleanup
let retry

function cleanup() {
  revoked = true
  clearTimeout(transferCleanup)
  transferCleanup = undefined
  retry = undefined
  const discarded = Number(samples.has('input')) + 2 * Number(samples.has('transfer'))
  for (const sample of samples.values()) sample.fill(0)
  samples.clear()
  return discarded
}

process.once('disconnect', cleanup)
process.on('message', message => {
  if (!binding && message?.type === 'bind' && uuid.test(message.instance)) {
    const { instance, sessionId, generation, organizationId } = message
    binding = { instance, sessionId, generation, organizationId }
    return
  }
  if (!binding || !Object.keys(binding).every(key => message?.[key] === binding[key])) return
  if (message.type === 'release' && uuid.test(message.attempt)) {
    cleanup()
    if (process.connected) process.send({ type: 'released', ...binding, attempt: message.attempt }, () => {})
    return
  }
  if (message.type === 'sample') {
    if (revoked || typeof message.kind !== 'string' || !Object.hasOwn(fixed, message.kind) || samples.has(message.kind)) return
    const expected = fixed[message.kind]
    if (Array.isArray(message.bytes) && message.bytes.length === expected.length &&
        expected.every((value, index) => value === message.bytes[index])) {
      samples.set(message.kind, Uint8Array.from(expected))
    }
    return
  }
  if (message?.type !== 'stop' ||
      typeof message.stopId !== 'string' || !uuid.test(message.stopId) ||
      typeof message.attempt !== 'string' || !uuid.test(message.attempt)) return
  revoked = true
  if (transferCleanup) {
    retry = message
    return
  }
  const finish = () => {
    const latest = retry
    acknowledge(message, cleanup())
    if (latest) acknowledge(latest, 0)
  }
  // Keep the original acknowledgement late even when a retry is already waiting.
  if (samples.has('transfer')) transferCleanup = setTimeout(finish, 150)
  else finish()
})

function acknowledge({ stopId, attempt }, discarded) {
  if (process.connected) {
    process.send({ type: 'cleaned', ...binding, stopId, attempt, discarded }, () => {})
  }
}
