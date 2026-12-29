const identifier = value => typeof value === 'string' && value.length <= 128 &&
  /^[A-Za-z0-9]/.test(value) && !/[^A-Za-z0-9._:-]/.test(value)

export const positiveInteger = value => Number.isSafeInteger(value) && value > 0
export const utcMillis = value => Number.isSafeInteger(value) && value >= 0 &&
  value <= 8_640_000_000_000_000

export function exactRecord(value, keys) {
  if (!value || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  const properties = Object.getOwnPropertyDescriptors(value)
  return Reflect.ownKeys(properties).length === keys.length &&
    keys.every(key => Object.hasOwn(properties, key) && properties[key].enumerable &&
      Object.hasOwn(properties[key], 'value'))
}

export const targetKeys = ['organizationId', 'siteId', 'deviceId', 'generation']

export function validTarget(target) {
  return identifier(target.organizationId) && identifier(target.siteId) &&
    identifier(target.deviceId) && positiveInteger(target.generation)
}

export function currentBinding(lookupCurrent, actor, target) {
  const { organizationId, siteId, deviceId, generation } = target
  let current
  try {
    current = lookupCurrent(actor, Object.freeze({ organizationId, siteId, deviceId }))
  } catch {
    return null
  }
  if (!current || current.organizationId !== organizationId || current.siteId !== siteId ||
      current.deviceId !== deviceId || current.generation !== generation ||
      !positiveInteger(current.observationEpoch) ||
      !['android', 'ios'].includes(current.platform) ||
      !['controller', 'share'].includes(current.role)) return null

  return current
}
