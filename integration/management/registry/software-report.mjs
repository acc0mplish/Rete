import { fail } from './validation.mjs'
import {
  softwareAdminAllowed, softwareDeviceInScope, softwareEnrollment, softwareReporterMatches,
  softwareReportingAllowed,
} from './software-authorization.mjs'
import {
  exactFields, isGeneration, isSoftwareFixtureId, isSoftwareVersion, projectSoftwareSnapshot,
} from './software-snapshot.mjs'

// All adapters are synchronous, server-owned synthetic fixtures. Audit must acknowledge a saved record.
export function createSoftwareInventory({ readDevice, listDeviceIds, resolveReporter, resolveAdmin, audit }) {
  const entries = new Map()

  function record(event) {
    let saved
    try {
      saved = audit(event)
    } catch {
      fail(503, 'unavailable')
    }
    if (saved !== true) fail(503, 'unavailable')
  }

  function reconcile(deviceId, device) {
    const entry = entries.get(deviceId)
    if (!entry) return
    if (!softwareEnrollment(device, deviceId) || entry.organizationId !== device.organizationId ||
        entry.generation !== device.generation || entry.bindingId !== device.bindingId) {
      entries.delete(deviceId)
      return
    }
    if (!softwareReportingAllowed(device) || entry.consentRevision !== device.consentRevision) {
      delete entry.snapshot
      delete entry.status
    } else if (entry.snapshot) {
      entry.snapshot.software = entry.snapshot.software.filter(item => device.allowedProducts.has(item.productId))
    }
  }

  // Call on every trusted lifecycle or consent transition, including when no admin reads.
  function reconcileDevice(deviceId) {
    if (!isSoftwareFixtureId(deviceId)) fail(400, 'invalid-device')
    reconcile(deviceId, readDevice(deviceId))
  }

  function report(session, input) {
    const reporter = resolveReporter(session)
    const deviceId = reporter?.deviceId
    if (!isSoftwareFixtureId(deviceId)) fail(403, 'forbidden')
    const device = readDevice(deviceId)
    reconcile(deviceId, device)
    if (!softwareEnrollment(device, deviceId) || !softwareReporterMatches(reporter, device)) {
      fail(403, 'forbidden')
    }
    const allowed = softwareReportingAllowed(device)
    const envelope = exactFields(input, ['sequence', 'snapshot'])
    const snapshot = allowed && envelope ? projectSoftwareSnapshot(input.snapshot, device.allowedProducts) : null
    const previous = entries.get(deviceId)
    const accepted = snapshot !== null && snapshot.deviceId === deviceId &&
      snapshot.generation === device.generation && isGeneration(input.sequence) &&
      input.sequence > (previous?.sequence ?? 0)
    record({
      action: 'report', organizationId: device.organizationId, deviceId,
      outcome: accepted ? 'accepted' : 'rejected',
    })
    if (!accepted) {
      if (allowed && !previous?.snapshot) {
        entries.set(deviceId, {
          organizationId: device.organizationId, generation: device.generation,
          bindingId: device.bindingId, consentRevision: device.consentRevision,
          sequence: previous?.sequence ?? 0, status: 'rejected',
        })
      }
      return { status: 'rejected' }
    }
    entries.set(deviceId, {
      organizationId: device.organizationId, generation: device.generation,
      bindingId: device.bindingId, consentRevision: device.consentRevision,
      sequence: input.sequence, status: 'reported', snapshot,
    })
    return { status: 'reported' }
  }

  function admin(session) {
    const access = resolveAdmin(session)
    if (!softwareAdminAllowed(access)) fail(403, 'forbidden')
    return access
  }

  function scopedRow(access, deviceId) {
    const device = readDevice(deviceId)
    if (!softwareDeviceInScope(access, device, deviceId)) return null
    reconcile(deviceId, device)
    const entry = entries.get(deviceId)
    return {
      deviceId, status: entry?.status ?? 'unreported',
      snapshot: entry?.snapshot ? structuredClone(entry.snapshot) : null,
    }
  }

  function auditRead(access, action, returnedCount) {
    record({ action, actorId: access.actorId, organizationId: access.organizationId, returnedCount })
  }

  function listSoftwareInventory(session, query = {}) {
    const access = admin(session)
    const filtered = !exactFields(query, [])
    if (filtered && (!exactFields(query, ['productId', 'version']) ||
        !isSoftwareFixtureId(query.productId) || !isSoftwareVersion(query.version))) fail(400, 'invalid-query')
    const { productId, version } = query
    const items = []
    for (const deviceId of new Set(listDeviceIds(access.organizationId))) {
      if (!isSoftwareFixtureId(deviceId)) continue
      const row = scopedRow(access, deviceId)
      if (!row) continue
      if (filtered && row.snapshot &&
          !row.snapshot.software.some(item => item.productId === productId && item.version === version)) continue
      items.push({ deviceId, status: row.status })
    }
    auditRead(access, 'list', items.length)
    return { scopeRevision: access.scopeRevision, items }
  }

  function read(session, deviceId) {
    const access = admin(session)
    if (!isSoftwareFixtureId(deviceId)) fail(400, 'invalid-device')
    const row = scopedRow(access, deviceId)
    auditRead(access, 'detail', Number(row !== null))
    return { scopeRevision: access.scopeRevision, row }
  }

  // #117 gets only the common projection through the same current scope and audit gates.
  function lookupSoftwareSnapshot(session, deviceId) {
    return read(session, deviceId).row?.snapshot ?? null
  }

  return { report, reconcileDevice, listSoftwareInventory, readSoftwareInventory: read, lookupSoftwareSnapshot }
}
