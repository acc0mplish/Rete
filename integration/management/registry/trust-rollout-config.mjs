const organizationIdPattern = /^[A-Za-z0-9_-]{1,64}$/
const keyIdPattern = /^[0-9a-f]{32}$/

function hasExactFields(value, fields) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === fields.length &&
    fields.every(field => Object.hasOwn(value, field))
}

function validRevision(organizationId, revision) {
  return typeof organizationId === 'string' && organizationIdPattern.test(organizationId) &&
    Number.isSafeInteger(revision) && revision > 0
}

function validKeyId(value) {
  return typeof value === 'string' && keyIdPattern.test(value)
}

export function parseTrustRollout(config) {
  const value = config.trustRollout
  if (value === undefined) return undefined
  if (hasExactFields(value, ['organizationId', 'revision', 'previousKeyId', 'targetKeyId'])) {
    const { organizationId, revision, previousKeyId, targetKeyId } = value
    if (organizationId === config.organization?.id && validRevision(organizationId, revision) &&
        validKeyId(previousKeyId) && validKeyId(targetKeyId) && previousKeyId !== targetKeyId) {
      return Object.freeze({ organizationId, revision, previousKeyId, targetKeyId })
    }
  }
  throw new Error('Invalid configuration: trustRollout')
}

export function validTrustObservation(value) {
  return hasExactFields(value, ['organizationId', 'revision', 'keyId']) &&
    validRevision(value.organizationId, value.revision) && validKeyId(value.keyId)
}
