import { fail } from './validation.mjs'

const unavailable = () => fail(503, 'unavailable')
const organizationMismatch = () => fail(400, 'organization-mismatch')

function readRows(db, sql, onError = unavailable) {
  try {
    return db.prepare(sql).all()
  } catch {
    onError()
  }
}

const organizationSql = 'SELECT singleton, id FROM organization LIMIT 2'

function validateOrganization(rows, organizationId, onError) {
  if (rows.length !== 1 || rows[0].singleton !== 1 || rows[0].id !== organizationId) onError()
}

function checkOrganization(db, organizationId, onError) {
  validateOrganization(readRows(db, organizationSql, onError), organizationId, onError)
}

function sameBinding(saved, expected, active) {
  return saved?.active === active && saved.generation === expected.generation &&
    saved.fingerprint === expected.fingerprint
}

export function createOrganizationGuard(db, organizationId) {
  let organization
  try {
    organization = db.prepare(organizationSql)
  } catch {
    unavailable()
  }
  return function checkCurrentOrganization() {
    let rows
    try {
      rows = organization.all()
    } catch {
      unavailable()
    }
    validateOrganization(rows, organizationId, unavailable)
  }
}

export function createActiveBindingGuard(db, organizationId) {
  const checkCurrentOrganization = createOrganizationGuard(db, organizationId)
  const certificate = db.prepare('SELECT 1 FROM used_certificate WHERE fingerprint = ?')

  return function checkActiveBinding(saved) {
    checkCurrentOrganization()
    let used
    try {
      used = certificate.get(saved.fingerprint)
    } catch {
      unavailable()
    }
    if (!used) unavailable()
  }
}

export function beginBindingCheck(db, organizationId) {
  const tables = new Set(readRows(db, `
    SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*'
  `).map(row => row.name))
  const previousCertificates = new Set()
  const previousInstallations = new Map()
  if (tables.size > 0) {
    if (!tables.has('organization')) organizationMismatch()
    checkOrganization(db, organizationId, organizationMismatch)
    if (!tables.has('installation') || !tables.has('used_certificate')) unavailable()

    for (const { fingerprint } of readRows(db, 'SELECT fingerprint FROM used_certificate')) {
      previousCertificates.add(fingerprint)
    }
    for (const row of readRows(db, 'SELECT id, generation, fingerprint, active FROM installation')) {
      if (!previousCertificates.has(row.fingerprint)) unavailable()
      previousInstallations.set(row.id, row)
    }
  }

  return function checkBindings(devices) {
    checkOrganization(db, organizationId, unavailable)
    const certificates = new Set(previousCertificates)
    const installations = new Map(previousInstallations)
    const assignments = new Map()
    for (const device of devices) {
      const { id, fingerprint } = device
      const previous = previousInstallations.get(id)
      if (!sameBinding(previous, device, 1)) {
        if (previous && device.generation <= previous.generation) unavailable()
        if (previousCertificates.has(fingerprint)) unavailable()
      }
      certificates.add(fingerprint)
      installations.set(id, device)
      assignments.set(id, device)
    }

    for (const { fingerprint } of readRows(db, 'SELECT fingerprint FROM used_certificate')) {
      if (!certificates.delete(fingerprint)) unavailable()
    }
    for (const row of readRows(db, 'SELECT id, generation, fingerprint, active FROM installation')) {
      const expected = installations.get(row.id)
      if (!expected || !sameBinding(row, expected, assignments.has(row.id) ? 1 : 0)) unavailable()
      installations.delete(row.id)
    }
    for (const { id, site, generation } of readRows(db, 'SELECT id, site, generation FROM assignment')) {
      const expected = assignments.get(id)
      if (!expected || expected.site !== site || expected.generation !== generation) unavailable()
      assignments.delete(id)
    }
    if (certificates.size || installations.size || assignments.size) unavailable()
  }
}
