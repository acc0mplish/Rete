export function validRelayPool(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535
}

export function validRelayObservation(value) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === 2 &&
    Object.hasOwn(value, 'pool') && Object.hasOwn(value, 'status') &&
    validRelayPool(value.pool) && (value.status === 'failed' || value.status === 'ok')
}
