const commonFields = {
  arch: ['x64', 'arm64', 'other'],
  space: ['enough', 'insufficient', 'unknown'],
}

const macPermissions = ['granted', 'denied', 'restart-required', 'unknown']
const linuxCapabilities = ['available', 'blocked', 'approval-required', 'unknown']
const platformFields = {
  windows: {
    install: ['system', 'user', 'unknown'],
    service: ['running', 'stopped', 'missing', 'not-applicable', 'unknown'],
    tray: ['running', 'stopped', 'unknown'],
    session: ['active', 'signed-out', 'unknown'],
  },
  macos: { screen: macPermissions, input: macPermissions },
  linux: {
    session: ['x11', 'wayland', 'headless', 'unknown'],
    capture: linuxCapabilities,
    input: linuxCapabilities,
  },
}

export function validPreflight(os, value) {
  if (typeof os !== 'string' || !Object.hasOwn(platformFields, os) ||
      value === null || typeof value !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return false
  }

  const fields = Object.entries({ ...commonFields, ...platformFields[os] })
  if (Reflect.ownKeys(value).length !== fields.length + 1 ||
      !Object.hasOwn(value, 'requiredMiB') ||
      !Number.isSafeInteger(value.requiredMiB) || value.requiredMiB < 1 || value.requiredMiB > 1048576 ||
      !fields.every(([key, allowed]) => Object.hasOwn(value, key) && allowed.includes(value[key]))) {
    return false
  }

  if (os === 'windows') {
    if (value.install === 'user') return value.service === 'not-applicable'
    if (value.install === 'system') return value.service !== 'not-applicable'
    return value.service === 'unknown'
  }
  if (os === 'linux') {
    const capabilities = [value.capture, value.input]
    return (value.session === 'wayland' || !capabilities.includes('approval-required')) &&
      (value.session !== 'headless' || !capabilities.includes('available'))
  }
  return true
}
