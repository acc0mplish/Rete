const idPattern = /^[A-Za-z0-9_-]{1,64}$/
const reportFields = ['id', 'generation', 'sequence', 'os', 'version']
const platforms = ['windows', 'macos', 'linux']

// SemVer, including the prerelease and build forms used by package metadata.
const versionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

export function fail(status, code) {
  throw Object.assign(new Error(code), { status, code })
}

export function isDeviceId(id) {
  return typeof id === 'string' && idPattern.test(id)
}

function isVersion(value) {
  if (typeof value !== 'string' || value.length > 128) return false
  const match = versionPattern.exec(value)
  return Boolean(match && !match[4]?.split('.').some(part => /^0[0-9]+$/.test(part)))
}

export function validateReport(body) {
  if (body === null || typeof body !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(body)) ||
      Reflect.ownKeys(body).length !== reportFields.length ||
      !reportFields.every(field => Object.hasOwn(body, field)) ||
      !isDeviceId(body.id) || !Number.isSafeInteger(body.generation) || body.generation < 1 ||
      !Number.isSafeInteger(body.sequence) || body.sequence < 1 ||
      !platforms.includes(body.os) || !isVersion(body.version)) {
    fail(400, 'invalid-report')
  }
}
