const fields = ['deviceId', 'generation', 'observedAt', 'software', 'os', 'arch', 'memoryBand']
const platforms = ['windows', 'macos', 'linux']
const architectures = ['x64', 'arm64', 'x86']
const memoryBands = ['under-4-gib', '4-to-8-gib', '8-to-16-gib', '16-to-32-gib', '32-plus-gib']

export function exactFields(value, keys) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      return descriptor?.enumerable === true && Object.hasOwn(descriptor, 'value')
    })
}

export const isSoftwareFixtureId = value => typeof value === 'string' &&
  /^(?:test|fixture)-[a-z0-9][a-z0-9_-]{0,55}$/u.exec(value)?.[0] === value
export const isSoftwareVersion = value => typeof value === 'string' &&
  /^(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){0,3}$/u.exec(value)?.[0] === value
export const isGeneration = value => Number.isSafeInteger(value) && value > 0

export function projectSoftwareSnapshot(value, allowedProducts) {
  if (!exactFields(value, fields)) return null
  const { deviceId, generation, observedAt, software, os, arch, memoryBand } = value
  if (!isSoftwareFixtureId(deviceId) || !isGeneration(generation) ||
      !Number.isSafeInteger(observedAt) || observedAt < 0 || observedAt > 8_640_000_000_000_000 ||
      !platforms.includes(os) || !architectures.includes(arch) || !memoryBands.includes(memoryBand) ||
      !Array.isArray(software) || software.length > 64 || !(allowedProducts instanceof Set)) return null

  const seen = new Set()
  const projected = []
  for (let index = 0; index < software.length; index++) {
    const item = Object.getOwnPropertyDescriptor(software, index)?.value
    if (!exactFields(item, ['productId', 'version'])) return null
    const { productId, version } = item
    if (!isSoftwareFixtureId(productId) || !allowedProducts.has(productId) ||
        !isSoftwareVersion(version) || seen.has(productId)) return null
    seen.add(productId)
    projected.push({ productId, version })
  }
  if (Reflect.ownKeys(software).length !== software.length + 1) return null
  return { deviceId, generation, observedAt, software: projected, os, arch, memoryBand }
}
