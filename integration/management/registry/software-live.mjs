import { readFileSync } from 'node:fs'
import { exactFields, isGeneration, isSoftwareVersion } from './software-snapshot.mjs'

const STALE_AFTER_MS = 24 * 60 * 60 * 1000
const MAX_PRODUCTS = 64
const MAX_APPROVED_VERSIONS = 64
const MAX_POLICY_DEVICES = 4096
const MAX_BINDING_LENGTH = 256
const MAX_OBSERVED_AT = 8_640_000_000_000_000
const idPattern = /^[A-Za-z0-9_-]{1,64}$/
const reportFields = ['id', 'generation', 'sequence', 'observedAt', 'consentRevision', 'products']
const policyFields = ['organizationId', 'consentRevision', 'devices', 'products']
const sampleTable = 'software_live_samples'

export function createLiveSoftware({ db, organizationId, requireReportBinding, scope, readScopedDevices, transact }) {
  return {
    softwareReport(fingerprint, body) {
      const policy = loadPolicy(organizationId)
      const report = validateReportBody(body)
      if (report === null) fail(400, 'invalid-software-report')
      if (report.consentRevision !== policy.consentRevision) fail(409, 'software-consent-mismatch')
      if (!policy.enrolled.has(pairKey(report.id, report.generation))) fail(403, 'software-report-not-enrolled')
      for (const product of report.products) {
        if (!policy.products.has(product.productId)) fail(400, 'software-product-not-allowed')
      }

      const row = requireReportBinding(fingerprint, { id: report.id, generation: report.generation })
      if (row === null || typeof row !== 'object' || row.id !== report.id ||
          row.generation !== report.generation || typeof row.binding !== 'string' ||
          row.binding.length === 0 || row.binding.length > MAX_BINDING_LENGTH) {
        fail(403, 'software-report-binding-invalid')
      }
      if (row.report_suspended === true || row.report_suspended === 1) {
        fail(409, 'software-report-suspended')
      }

      return transact(() => {
        ensureSchema(db)
        const previous = readSample(db, row.binding, policy.consentRevision)
        if (previous !== null && previous.id === report.id && previous.generation === report.generation) {
          if (report.sequence <= previous.sequence) fail(409, 'software-sequence-not-monotonic')
          if (report.observedAt < previous.observedAt) fail(409, 'software-timestamp-not-monotonic')
        }
        writeSample(db, row.binding, report)
        return {
          id: report.id,
          generation: report.generation,
          sequence: report.sequence,
          observedAt: report.observedAt,
          consentRevision: report.consentRevision,
        }
      })
    },

    softwareLive(member) {
      const access = scope(member)
      if (access === null || typeof access !== 'object' || access.admin !== true) {
        fail(403, 'software-live-admin-required')
      }
      const allowed = access.allowed
      const allowedSites = allowed instanceof Set ? allowed
        : new Set(Array.isArray(allowed) ? allowed : [])
      const policy = loadPolicy(organizationId)
      const saved = readScopedDevices(allowed)
      if (!Array.isArray(saved)) fail(500, 'software-live-devices-invalid')

      ensureSchema(db)
      const now = Date.now()
      const items = []
      const seen = new Set()
      for (const device of saved) {
        if (device === null || typeof device !== 'object') continue
        const { id, generation, binding, site } = device
        if (!isDeviceId(id) || !isGeneration(generation) ||
            typeof binding !== 'string' || binding.length === 0 || binding.length > MAX_BINDING_LENGTH) continue
        if (!allowedSites.has(site) || seen.has(id)) continue
        seen.add(id)

        const suspended = device.report_suspended === true || device.report_suspended === 1
        const sample = readSample(db, binding, policy.consentRevision)
        const usable = sample !== null && sample.id === id && sample.generation === generation
        const observedAt = usable ? sample.observedAt : null
        const products = usable ? projectProducts(sample.products, policy) : []
        const status = suspended ? 'suspended'
          : !usable ? 'unreported'
          : now - observedAt > STALE_AFTER_MS ? 'stale' : 'reported'
        items.push({ id, generation, status, observedAt, products })
      }
      items.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
      return { items }
    },
  }
}

const isDeviceId = value => typeof value === 'string' && idPattern.test(value)
const pairKey = (id, generation) => `${id}:${generation}`

function fail(status, code) {
  throw Object.assign(new Error(code), { status, code })
}

function isExactArray(value, max) {
  return Array.isArray(value) && value.length <= max &&
    Reflect.ownKeys(value).length === value.length + 1
}

function parsePolicy(raw) {
  if (!exactFields(raw, policyFields)) return null
  const { organizationId, consentRevision, devices, products } = raw
  if (!isDeviceId(organizationId) || !isGeneration(consentRevision) ||
      !isExactArray(devices, MAX_POLICY_DEVICES) || !isExactArray(products, MAX_PRODUCTS)) return null

  const enrolled = new Set()
  const seenDevices = new Set()
  for (let index = 0; index < devices.length; index++) {
    const entry = Object.getOwnPropertyDescriptor(devices, index)?.value
    if (!exactFields(entry, ['id', 'generation'])) return null
    if (!isDeviceId(entry.id) || !isGeneration(entry.generation) || seenDevices.has(entry.id)) return null
    seenDevices.add(entry.id)
    enrolled.add(pairKey(entry.id, entry.generation))
  }

  const productMap = new Map()
  for (let index = 0; index < products.length; index++) {
    const entry = Object.getOwnPropertyDescriptor(products, index)?.value
    if (!exactFields(entry, ['productId', 'approvedVersions'])) return null
    if (!isDeviceId(entry.productId) || productMap.has(entry.productId) ||
        !isExactArray(entry.approvedVersions, MAX_APPROVED_VERSIONS)) return null
    const approved = new Set()
    for (let versionIndex = 0; versionIndex < entry.approvedVersions.length; versionIndex++) {
      const version = Object.getOwnPropertyDescriptor(entry.approvedVersions, versionIndex)?.value
      if (!isSoftwareVersion(version) || approved.has(version)) return null
      approved.add(version)
    }
    productMap.set(entry.productId, approved)
  }

  return { organizationId, consentRevision, enrolled, products: productMap }
}

function loadPolicy(organizationId) {
  const path = process.env.RETE_SOFTWARE_POLICY
  if (typeof path !== 'string' || path.trim() === '') fail(404, 'software-policy-unavailable')
  let source
  try {
    source = readFileSync(path, 'utf8')
  } catch {
    fail(404, 'software-policy-unavailable')
  }
  let raw
  try {
    raw = JSON.parse(source)
  } catch {
    fail(404, 'software-policy-invalid')
  }
  const policy = parsePolicy(raw)
  if (policy === null) fail(404, 'software-policy-invalid')
  if (policy.organizationId !== organizationId) fail(404, 'software-policy-organization-mismatch')
  return policy
}

function validateReportBody(body) {
  if (!exactFields(body, reportFields)) return null
  const { id, generation, sequence, observedAt, consentRevision, products } = body
  if (!isDeviceId(id) || !isGeneration(generation) ||
      !Number.isSafeInteger(sequence) || sequence < 1 ||
      !Number.isSafeInteger(observedAt) || observedAt < 0 || observedAt > MAX_OBSERVED_AT ||
      !isGeneration(consentRevision) || !isExactArray(products, MAX_PRODUCTS)) return null
  const seen = new Set()
  const projected = []
  for (let index = 0; index < products.length; index++) {
    const item = Object.getOwnPropertyDescriptor(products, index)?.value
    if (!exactFields(item, ['productId', 'version'])) return null
    const { productId, version } = item
    if (!isDeviceId(productId) || !isSoftwareVersion(version) || seen.has(productId)) return null
    seen.add(productId)
    projected.push({ productId, version })
  }
  return { id, generation, sequence, observedAt, consentRevision, products: projected }
}

function projectProducts(products, policy) {
  return products.map(({ productId, version }) => {
    const approved = policy.products.get(productId)
    const patch = approved === undefined ? 'unknown'
      : approved.has(version) ? 'approved' : 'update-required'
    return { productId, version, patch }
  })
}

function ensureSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${sampleTable} (
    binding TEXT NOT NULL,
    consent_revision INTEGER NOT NULL,
    device_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    sequence INTEGER NOT NULL,
    observed_at INTEGER NOT NULL,
    products TEXT NOT NULL,
    PRIMARY KEY (binding, consent_revision)
  )`)
}

function parseStoredProducts(serialized) {
  let parsed
  try {
    parsed = JSON.parse(serialized)
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length > MAX_PRODUCTS) return null
  const seen = new Set()
  const products = []
  for (const item of parsed) {
    if (!exactFields(item, ['productId', 'version'])) return null
    if (!isDeviceId(item.productId) || !isSoftwareVersion(item.version) || seen.has(item.productId)) return null
    seen.add(item.productId)
    products.push({ productId: item.productId, version: item.version })
  }
  return products
}

function readSample(db, binding, consentRevision) {
  const row = db.prepare(
    `SELECT device_id, generation, sequence, observed_at, products FROM ${sampleTable} WHERE binding = ? AND consent_revision = ?`
  ).get(binding, consentRevision)
  if (row === undefined || row === null) return null
  const products = parseStoredProducts(row.products)
  if (products === null || !isDeviceId(row.device_id) || !isGeneration(row.generation) ||
      !Number.isSafeInteger(row.sequence) || row.sequence < 1 ||
      !Number.isSafeInteger(row.observed_at) || row.observed_at < 0 || row.observed_at > MAX_OBSERVED_AT) {
    return null
  }
  return {
    id: row.device_id,
    generation: row.generation,
    sequence: row.sequence,
    observedAt: row.observed_at,
    products,
  }
}

function writeSample(db, binding, sample) {
  db.prepare(
    `INSERT INTO ${sampleTable} (binding, consent_revision, device_id, generation, sequence, observed_at, products)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(binding, consent_revision) DO UPDATE SET
       device_id = excluded.device_id,
       generation = excluded.generation,
       sequence = excluded.sequence,
       observed_at = excluded.observed_at,
       products = excluded.products`
  ).run(
    binding,
    sample.consentRevision,
    sample.id,
    sample.generation,
    sample.sequence,
    sample.observedAt,
    JSON.stringify(sample.products)
  )
}
