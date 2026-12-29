import { isGeneration, isSoftwareFixtureId } from './software-snapshot.mjs'

export function softwareEnrollment(device, deviceId) {
  return isSoftwareFixtureId(deviceId) && device?.deviceId === deviceId &&
    isSoftwareFixtureId(device.organizationId) && isSoftwareFixtureId(device.groupId) &&
    isSoftwareFixtureId(device.bindingId) && isGeneration(device.generation) &&
    device.management === 'managed' && device.lifecycle === 'active'
}

export function softwareReportingAllowed(device) {
  return device.reportingEnabled === true && device.inventoryConsent === true &&
    isGeneration(device.consentRevision) && device.policy === 'allow' && device.moduleDecision === 'Allow' &&
    device.allowedProducts instanceof Set && [...device.allowedProducts].every(isSoftwareFixtureId)
}

export function softwareReporterMatches(reporter, device) {
  return reporter?.permissions?.softwareReport === true &&
    reporter.deviceId === device.deviceId && reporter.organizationId === device.organizationId &&
    reporter.generation === device.generation && reporter.bindingId === device.bindingId &&
    reporter.consentRevision === device.consentRevision
}

export function softwareAdminAllowed(access) {
  return access?.role === 'admin' && access.permissions?.softwareRead === true &&
    isSoftwareFixtureId(access.actorId) && isSoftwareFixtureId(access.organizationId) &&
    isGeneration(access.scopeRevision) && access.groups instanceof Set &&
    [...access.groups].every(isSoftwareFixtureId)
}

export function softwareDeviceInScope(access, device, deviceId) {
  return softwareEnrollment(device, deviceId) && access.organizationId === device.organizationId &&
    access.groups.has(device.groupId)
}
