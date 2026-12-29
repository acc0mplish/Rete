const organizationIdPattern = /^[A-Za-z0-9_-]{1,64}(?![\s\S])/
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

export function validKeyId(value) {
  return typeof value === 'string' && value.length === 32 && keyIdPattern.test(value)
}

function validKeyPair(organizationId, revision, previousKeyId, targetKeyId) {
  return validRevision(organizationId, revision) && validKeyId(previousKeyId) &&
    validKeyId(targetKeyId) && previousKeyId !== targetKeyId
}

export function parseTrustCheckpoint(value) {
  if (!hasExactFields(value, ['organizationId', 'revision', 'previousKeyId', 'targetKeyId', 'retiredKeyIds'])) return
  const { organizationId, revision, previousKeyId, targetKeyId, retiredKeyIds } = value
  if (!validKeyPair(organizationId, revision, previousKeyId, targetKeyId) || !Array.isArray(retiredKeyIds)) return
  const retired = new Set()
  for (let index = 0; index < retiredKeyIds.length; index++) {
    const id = retiredKeyIds[index]
    if (!Object.hasOwn(retiredKeyIds, index) || !validKeyId(id) || retired.has(id) ||
        id === previousKeyId || id === targetKeyId) return
    retired.add(id)
  }
  return { organizationId, revision, previousKeyId, targetKeyId, retired }
}

export function parseTrustRollout(config) {
  const value = config.trustRollout
  if (value === undefined) return undefined
  if (hasExactFields(value, ['organizationId', 'revision', 'previousKeyId', 'targetKeyId'])) {
    const { organizationId, revision, previousKeyId, targetKeyId } = value
    if (organizationId === config.organization?.id && validKeyPair(organizationId, revision, previousKeyId, targetKeyId)) {
      return Object.freeze({ organizationId, revision, previousKeyId, targetKeyId })
    }
  }
  throw new Error('Invalid configuration: trustRollout')
}

export function validTrustObservation(value) {
  return hasExactFields(value, ['organizationId', 'revision', 'keyId']) &&
    validRevision(value.organizationId, value.revision) && validKeyId(value.keyId)
}
