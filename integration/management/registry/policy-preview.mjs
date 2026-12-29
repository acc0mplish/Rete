import { fail, isDeviceId } from './validation.mjs'

const actions = ['deny', 'approval_required', 'allow']
const viewOnlyModule = 'session.view-only'
const modules = ['terminal', 'clipboard.text-image', viewOnlyModule]
const invalid = () => fail(400, 'invalid-preview')

function hasKeys(value, keys) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key))
}

function isDigest(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function validException(value, isId) {
  return value === null || (hasKeys(value, ['id', 'action']) &&
    isId(value.id) && actions.includes(value.action))
}

function targetIds(body) {
  if (!hasKeys(body, ['module', 'organization', 'group', 'device', 'targets']) ||
      !modules.includes(body.module) || !actions.includes(body.organization) ||
      !validException(body.group, isDigest) || !validException(body.device, isDeviceId) ||
      !Array.isArray(body.targets) || body.targets.length < 1 || body.targets.length > 100) invalid()

  const ids = new Set()
  for (const target of body.targets) {
    if (!hasKeys(target, ['id', 'editVersion']) || !isDeviceId(target.id) ||
        !isDigest(target.editVersion) || ids.has(target.id)) invalid()
    ids.add(target.id)
  }
  return [...ids]
}

export function previewPolicy({ admin, revision }, body, readTargets, readObservations) {
  if (!admin) fail(403, 'forbidden')
  const ids = targetIds(body)
  const current = readTargets(ids)
  if (current.size !== ids.length) fail(404, 'not-found')
  if (body.targets.some(({ id, editVersion }) => current.get(id).editVersion !== editVersion)) {
    fail(409, 'stale-preview')
  }

  const { module, organization, group, device } = body
  if ((group && !ids.some(id => current.get(id).groupId === group.id)) ||
      (device && !current.has(device.id))) invalid()

  const eligible = readObservations && module !== viewOnlyModule
    ? ids.filter(id => current.get(id).observationEligible)
    : []
  const observations = eligible.length ? readObservations(eligible, module) : null
  const items = ids.map(id => {
    const { generation, groupId } = current.get(id)
    const groupAction = group?.id === groupId ? group.action : null
    const deviceAction = device?.id === id ? device.action : null
    const candidates = new Set([organization, groupAction, deviceAction].filter(action => action !== null))
    const observed = observations?.get(id)
    return {
      id, generation, groupId, organization, group: groupAction, device: deviceAction,
      proposed: actions.find(action => candidates.has(action)),
      conflict: candidates.size > 1,
      local: observed?.local ?? 'unknown', effective: observed?.effective ?? 'unknown',
      ...(observed && { observation: { version: observed.version, receivedAt: observed.receivedAt } }),
    }
  })
  return { scopeRevision: revision, module, items }
}
