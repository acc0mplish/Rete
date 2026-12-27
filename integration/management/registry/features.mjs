const profiles = ['full', 'controller', 'agent']
const modules = new Map([
  ['terminal', '터미널'],
  ['clipboard.text-image', '텍스트·이미지 클립보드'],
  ['core.host', '호스트 기능'],
])
const statuses = ['available', 'not-included', 'policy-blocked', 'permission-required']
export const featureStatuses = [...statuses, 'not-applicable', 'unknown']

export function validFeatureQuery(feature, status) {
  if (feature === null) return status === null
  return modules.has(feature) &&
    (status === null || featureStatuses.includes(status)) &&
    (status !== 'not-applicable' || feature === 'core.host')
}

function isRecord(value) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
}

export function validFeatures(value) {
  if (!isRecord(value) || Reflect.ownKeys(value).length !== 2 ||
      !Object.hasOwn(value, 'profile') || !Object.hasOwn(value, 'modules') ||
      !profiles.includes(value.profile) || !isRecord(value.modules)) return false

  const ids = Reflect.ownKeys(value.modules)
  return ids.length > 0 && ids.every(id => {
    if (!modules.has(id)) return false
    const status = value.modules[id]
    if (id === 'core.host' && value.profile === 'controller') return status === 'not-applicable'
    return statuses.includes(status)
  })
}

export function projectFeatures(features, receivedAt) {
  const capabilities = []
  for (const [id, label] of modules) {
    if (!Object.hasOwn(features.modules, id)) continue
    const reportedStatus = features.modules[id]
    capabilities.push({
      id,
      label,
      available: { kind: 'observed', value: reportedStatus === 'available', observedAt: receivedAt },
      reportedStatus,
    })
  }
  return {
    profile: { kind: 'observed', value: features.profile, observedAt: receivedAt },
    capabilities,
  }
}
