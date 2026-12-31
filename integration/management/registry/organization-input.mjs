const absent = Symbol('absent')
const collections = ['sites', 'members', 'devices']
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function ownValue(input, key) {
  const property = Object.getOwnPropertyDescriptor(input, key)
  if (property && Object.hasOwn(property, 'value')) return property.value
  if (property || key in input) throw new TypeError('Invalid organization input property')
  return absent
}

function matchingOwner(input, id) {
  const owner = ownValue(input, 'organizationId')
  return (owner === absent || owner === id) && ownValue(input, 'organizations') === absent
}

function matchingDefinition(organization, id) {
  const seen = new Set()
  while (organization !== absent) {
    if (!record(organization) || seen.has(organization) ||
        ownValue(organization, 'id') !== id || !matchingOwner(organization, id)) return false
    seen.add(organization)
    organization = ownValue(organization, 'organization')
  }
  return true
}

export function validOrganizationInput(config) {
  try {
    if (!record(config)) return false
    const organization = ownValue(config, 'organization')
    if (!record(organization)) return false
    const id = ownValue(organization, 'id')
    if (typeof id !== 'string' || id.trim().length === 0 ||
        !matchingOwner(config, id) || !matchingDefinition(organization, id)) return false

    for (const key of collections) {
      const rows = ownValue(config, key)
      if (!Array.isArray(rows)) continue
      const length = ownValue(rows, 'length')
      for (let index = 0; index < length; index++) {
        const row = ownValue(rows, String(index))
        if (row === null || typeof row !== 'object') continue
        if (!matchingOwner(row, id) ||
            !matchingDefinition(ownValue(row, 'organization'), id)) return false
      }
    }
    return true
  } catch {
    return false
  }
}
