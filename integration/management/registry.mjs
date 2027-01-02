import { createHash, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createAccessLedger } from './registry/access-ledger.mjs'
import { createAssetLookup, reconcileAssetLookup } from './registry/asset-lookup.mjs'
import { checkAssignments, createAssignments, planAssignments, reconcileAssignments } from './registry/assignments.mjs'
import { createGroupImpact } from './registry/group-impact.mjs'
import { reconcileBatchDevice } from './registry/batch-device.mjs'
import { createBatchHistory, reconcileBatchHistory } from './registry/batch-history.mjs'
import { createBatchWatch, reconcileBatchWatch } from './registry/batch-watch.mjs'
import { beginBindingCheck, createActiveBindingGuard, createOrganizationGuard } from './registry/binding-integrity.mjs'
import { createBulkPreflight, reportState } from './registry/bulk-preflight.mjs'
import { createConsoleLoginAudit } from './registry/console-login-audit.mjs'
import { createDesktopBuildStore, reconcileDesktopBuild } from './registry/desktop-build.mjs'
import { indexDeviceDepartments, validDeviceDepartments } from './registry/device-department.mjs'
import { bindPolicyAuditWrite } from './registry/policy-audit-write.mjs'
import { createDeviceAuditStore } from './registry/device-audit-store.mjs'
import { createEnrollmentAudit, reconcileEnrollmentAudit } from './registry/enrollment-audit.mjs'
import { createFirstReceipt, reconcileFirstReceipt } from './registry/first-receipt.mjs'
import { createEnrollmentException, reconcileEnrollmentExceptions } from './registry/enrollment-exception.mjs'
import { createEnrollmentHold } from './registry/enrollment-hold.mjs'
import { initializeEnrollmentOperations } from './registry/enrollment-hold-init.mjs'
import { reconcileEnrollmentHold } from './registry/enrollment-hold-store.mjs'
import { createEnrollmentReader, readEnrollmentBindings, reconcileEnrollment } from './registry/enrollment.mjs'
import { createInstallationIngressGuard } from './registry/installation-ingress.mjs'
import { reconcileEnrollmentReviews, validEnrollmentCandidates } from './registry/enrollment-review.mjs'
import { createFeatureStore, reconcileFeatures } from './registry/feature-store.mjs'
import { createFieldQueue, reconcileFieldQueue } from './registry/field-queue.mjs'
import {
  createFieldRecovery, createFieldRecoveryAuthorization, reconcileFieldRecovery,
} from './registry/field-recovery.mjs'
import { createFieldReturn, reconcileFieldReturn } from './registry/field-return.mjs'
import { createGroupChanges, reconcileGroupChanges } from './registry/group-changes.mjs'
import { readGroupHealth } from './registry/group-health.mjs'
import { createGroupPolicyReader } from './registry/group-policy.mjs'
import { createGroupPreflight } from './registry/group-preflight.mjs'
import { readGroupRecoveries } from './registry/group-recoveries.mjs'
import { createRecoveryImpactAudit, reconcileRecoveryImpactAudit } from './registry/recovery-impact-audit.mjs'
import { createMemberScopes, reconcileMemberScopes } from './registry/member-scopes.mjs'
import { indexMemberTeams, validMemberTeams } from './registry/member-teams.mjs'
import { createOnboardingReader } from './registry/onboarding.mjs'
import { createOperatorAccess } from './registry/operator-access.mjs'
import { validOrganizationInput } from './registry/organization-input.mjs'
import { validateOutages } from './registry/outages.mjs'
import { createPageReader } from './registry/page.mjs'
import { createPolicyChanges } from './registry/policy-changes.mjs'
import { createDesktopChanges } from './registry/desktop-changes.mjs'
import { createPreflightChanges } from './registry/preflight-changes.mjs'
import { policyObservationEligible, readPolicyEvidence } from './registry/policy-filter.mjs'
import { createPolicyObservations, reconcilePolicyObservations } from './registry/policy-observation.mjs'
import { previewPolicy } from './registry/policy-preview.mjs'
import { createPolicyPreviewAudit, reconcilePolicyPreviewAudit } from './registry/policy-preview-audit.mjs'
import { createPreviewTargets } from './registry/policy-preview-targets.mjs'
import { createPreflightStore, reconcilePreflight } from './registry/preflight-store.mjs'
import { createReceiptHistory, reconcileReceiptAudit } from './registry/receipt-history.mjs'
import { actorHash, reconcileReceipts } from './registry/receipts.mjs'
import { parseConsoleJob, readConsoleJobReceipt, recordConsoleJobReceipt } from './registry/console-job-receipt.mjs'
import { createRelayAlerts } from './registry/relay-alerts.mjs'
import { createStoredReportBindingVerifier } from './registry/report-binding-verification.mjs'
import { createReportCertificates, reconcileReportCertificates } from './registry/report-certificate.mjs'
import { createReportControl, reconcileReportControl } from './registry/report-control.mjs'
import { createReportLease, reconcileReportLease } from './registry/report-lease.mjs'
import { validateReportLease } from './registry/report-lease-input.mjs'
import { createReportRecovery, reconcileReportRecovery } from './registry/report-recovery.mjs'
import { createWatchAttempts } from './registry/watch-attempts.mjs'
import { createReportWatch } from './registry/report-watch.mjs'
import { createReportWatchAudit, reconcileReportWatchAudit } from './registry/report-watch-audit.mjs'
import { createWatchEvidence } from './registry/watch-evidence.mjs'
import {
  createMobileLive, mobileReportsEnabled, reconcileMobileLive,
} from './registry/mobile-live.mjs'
import { validReport as validMobileReport } from './registry/mobile-state.mjs'
import { requireReportWrite } from './registry/report-write.mjs'
import { createReports, reconcileReports } from './registry/reports.mjs'
import {
  createRetiredReader, createRetiredRecoveryAudit, reconcileRetiredRecoveryAudit,
} from './registry/retired.mjs'
import { captureRetirements, createRetiredRecovery } from './registry/retired-recovery.mjs'
import { createReviews, reconcileReviews } from './registry/reviews.mjs'
import { createServiceAuditSummary, reconcileServiceAuditSummary } from './registry/service-audit-summary.mjs'
import { createServiceInventory, reconcileServiceInventory } from './registry/service-inventory.mjs'
import { createServicePolicy, reconcileServicePolicy } from './registry/service-policy.mjs'
import { createServiceWatches, reconcileServiceWatches } from './registry/service-watches.mjs'
import { createLiveSoftware } from './registry/software-live.mjs'
import { createSupportPreviewAccess } from './registry/support-preview.mjs'
import { createTeamBook, reconcileTeamBook } from './registry/team-book.mjs'
import { createTeamBookAudit, reconcileTeamBookAudit } from './registry/team-book-audit.mjs'
import { createTeamDirectory } from './registry/team-directory.mjs'
import { createLiveRooms } from './registry/live-rooms.mjs'
import { parseTrustRollout } from './registry/trust-rollout-config.mjs'
import { readTrustCheckpoint } from './registry/trust-checkpoint.mjs'
import { createTrustRollout, reconcileTrustRollout, verifyTrustRolloutCheckpoint } from './registry/trust-rollout.mjs'
import { fail, isDeviceId, readinessState, validateReadiness, validateReport,
  validPlannedAssets, validVersionTargets } from './registry/validation.mjs'
import { projectVersionTarget } from './registry/versions.mjs'
import { validId } from './server/config.mjs'
const osOptions = [
  { id: 'windows', label: 'Windows' },
  { id: 'macos', label: 'macOS' },
  { id: 'linux', label: 'Linux' },
  { id: 'unknown', label: '미보고' },
]
function transaction(db, operation, begin = 'BEGIN IMMEDIATE') {
  db.exec(begin)
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) {
      try { db.exec('ROLLBACK') } catch {}
    }
    throw error
  }
}
function reportTransaction(transact, operation) {
  try { return transact(operation) } catch (error) {
    // Extended SQLite codes retain SQLITE_BUSY (5) or SQLITE_LOCKED (6) in the low byte.
    const primary = error.code === 'ERR_SQLITE_ERROR' ? error.errcode & 0xff : undefined
    if (primary === 5 || primary === 6) fail(503, 'unavailable')
    throw error
  }
}

function reconcile(db, config, sites, outages, plannedAssets, enrollmentCandidates, members, rollout, startup,
  scope, transact, enrollmentCodesEnabled, checkpoint, mobileReports) {
  return transact(() => {
    verifyTrustRolloutCheckpoint(db, config.organization.id, rollout, checkpoint)
    const checkInstallations = beginBindingCheck(db, config.organization.id)
    const devices = config.devices.map(device => ({ ...device }))
    const enrollmentBefore = readEnrollmentBindings(db)
    const expected = planAssignments(devices, enrollmentBefore)
    const retirements = captureRetirements(db, enrollmentBefore, expected)
    db.exec(`
      CREATE TABLE IF NOT EXISTS organization (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        id TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS console_login_audit (
        organization_id TEXT NOT NULL,
        actor_hash TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('read', 'revoke')),
        recorded_at TEXT NOT NULL,
        other_count INTEGER NOT NULL CHECK (other_count BETWEEN 0 AND 4095 AND
          (action = 'read' OR other_count > 0))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS installation (
        id TEXT PRIMARY KEY,
        generation INTEGER NOT NULL,
        fingerprint TEXT NOT NULL UNIQUE,
        active INTEGER NOT NULL CHECK (active IN (0, 1)),
        sequence INTEGER NOT NULL DEFAULT 0,
        os TEXT,
        version TEXT,
        received_at TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS used_certificate (
        fingerprint TEXT PRIMARY KEY
      ) STRICT;
    `)
    db.prepare('INSERT OR IGNORE INTO organization VALUES (1, ?)').run(config.organization.id)
    if (db.prepare('SELECT id FROM organization').get().id !== config.organization.id) {
      fail(400, 'organization-mismatch')
    }
    const store = reconcileEnrollmentHold(db, config.organization.id, members)
    const { paused } = store.read()

    const approved = new Set()
    const find = db.prepare('SELECT * FROM installation WHERE id = ?')
    const resetObservation = db.prepare(
      'UPDATE installation SET os = NULL, version = NULL, received_at = NULL WHERE id = ?',
    )
    for (const { id } of config.plannedAssets ?? []) {
      if (find.get(id)) fail(400, 'invalid-planned-assets')
    }
    const used = db.prepare('SELECT 1 FROM used_certificate WHERE fingerprint = ?')
    const saveCertificate = db.prepare('INSERT INTO used_certificate VALUES (?)')
    const bind = db.prepare(`
      INSERT INTO installation (id, generation, fingerprint, active) VALUES (?, ?, ?, 1)
      ON CONFLICT(id) DO UPDATE SET generation = excluded.generation,
        fingerprint = excluded.fingerprint, active = 1, sequence = 0,
        os = NULL, version = NULL, received_at = NULL
    `)
    for (const device of devices) {
      const { id, generation, fingerprint } = device
      if (!isDeviceId(id) || !Number.isSafeInteger(generation) || generation < 1 ||
          typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprint) ||
          approved.has(id)) {
        fail(400, 'invalid-device-binding')
      }
      approved.add(id)
      const previous = find.get(id)
      if (previous?.generation === generation && previous.fingerprint === fingerprint && previous.active) {
        if (enrollmentBefore.get(id)?.site !== device.site) {
          if (paused) fail(409, 'enrollment-paused')
          resetObservation.run(id)
        }
        continue
      }
      if (paused) fail(409, 'enrollment-paused')
      if ((previous && generation <= previous.generation) || used.get(fingerprint)) {
        fail(400, 'invalid-device-binding')
      }
      if (saveCertificate.run(fingerprint).changes !== 1) fail(503, 'unavailable')
      if (bind.run(id, generation, fingerprint).changes !== 1) fail(503, 'unavailable')
    }
    const retire = db.prepare('UPDATE installation SET active = 0 WHERE id = ?')
    for (const { id } of db.prepare('SELECT id FROM installation WHERE active = 1').all()) {
      if (!approved.has(id) && retire.run(id).changes !== 1) fail(503, 'unavailable')
    }
    reconcileAssignments(db, expected)
    reconcileFirstReceipt(db)
    reconcileReportCertificates(db)
    reconcileGroupChanges(db)
    const checkEvidence = reconcileEnrollment(db, enrollmentBefore, expected, retirements)
    reconcileFeatures(db)
    reconcileDesktopBuild(db)
    reconcilePreflight(db)
    reconcileReceipts(db)
    reconcileReceiptAudit(db)
    reconcileReports(db)
    reconcilePolicyObservations(db)
    reconcilePolicyPreviewAudit(db)
    reconcileReportControl(db)
    reconcileFieldRecovery(db)
    reconcileRetiredRecoveryAudit(db)
    reconcileFieldReturn(db)
    reconcileFieldQueue(db)
    reconcileReportLease(db)
    reconcileBatchWatch(db)
    reconcileBatchDevice(db)
    reconcileBatchHistory(db)
    reconcileMemberScopes(db)
    reconcileTeamBook(db)
    reconcileTeamBookAudit(db)
    reconcileReportWatchAudit(db)
    reconcileReviews(db, sites, outages)
    reconcileReportRecovery(db)
    reconcileRecoveryImpactAudit(db)
    reconcileServiceInventory(db)
    reconcileServicePolicy(db)
    reconcileServiceWatches(db)
    reconcileServiceAuditSummary(db)
    const bindings = reconcileEnrollmentReviews(db, config.organization.id, plannedAssets, enrollmentCandidates)
    store.finishStartup()
    reconcileEnrollmentAudit(db)
    reconcileAssetLookup(db)
    const exceptionBindings = reconcileEnrollmentExceptions(
      db, config.organization.id, plannedAssets, enrollmentCandidates, members,
    )
    const checkRoster = () => {
      checkInstallations(devices)
      checkAssignments(db, expected)
    }
    const checkBindings = () => { checkRoster(); checkEvidence() }
    const token = reconcileTrustRollout(db, config.organization.id, rollout, startup, checkRoster)
    const enrollmentOperations = initializeEnrollmentOperations({
      db, organizationId: config.organization.id, store, bindings, plannedAssets, enrollmentCandidates,
      enabled: enrollmentCodesEnabled, members, scope, transact,
    })
    checkBindings()
    store.read()
    if (mobileReports) reconcileMobileLive(db, config.organization.id)
    return { enrollmentBindings: bindings, exceptionBindings, token, store, ...enrollmentOperations }
  })
}
function deviceRow(device, site, saved, asOf, outage, versionTargets) {
  const row = {
    id: device.id,
    name: device.name,
    site: { id: site.id, label: site.label },
    os: saved.os ?? 'unknown',
    version: saved.version ?? '미보고',
    lastReportAt: saved.received_at,
    reportState: reportState(saved, asOf, outage),
  }
  if (versionTargets) row.versionTarget = projectVersionTarget(row, versionTargets)
  if (saved.report_suspended) row.reportSuspended = true
  return row
}
export function createRegistry(config, dependencies = {}) {
  if (!validOrganizationInput(config)) fail(400, 'organization-mismatch')
  if (!validDeviceDepartments(config.devices, validId)) fail(400, 'invalid-device-department')
  const rollout = parseTrustRollout(config)
  if (!validVersionTargets(config.versionTargets)) fail(400, 'invalid-version-targets')
  const targets = Object.assign(Object.create(null), config.versionTargets)
  const versionTargets = Object.keys(targets).length === 0 ? null : targets
  const devices = new Map(config.devices.map(device => [device.id, { ...device }]))
  const departments = indexDeviceDepartments(config.devices)
  const sites = new Map(config.sites.map(site => [site.id, { id: site.id, label: site.label }]))
  const outages = new Map([...validateOutages(config.collectionOutages, sites)].map(
    ([id, lastConfirmedAt]) => [id, { site: sites.get(id), lastConfirmedAt }],
  ))
  if (!validPlannedAssets(config.plannedAssets, sites, devices)) fail(400, 'invalid-planned-assets')
  const plannedAssets = (config.plannedAssets ?? []).map(asset => ({ ...asset }))
  if (!validEnrollmentCandidates(config.enrollmentCandidates, plannedAssets)) {
    fail(400, 'invalid-enrollment-candidates')
  }
  const enrollmentCandidates = (config.enrollmentCandidates ?? []).map(({ id, spkiSha256 }) => ({ id, spkiSha256 }))
  const members = new Map(config.members.map(member => [member.id, { ...member, sites: [...member.sites] }]))
  if (!validMemberTeams(config.memberTeams, members, validId)) fail(400, 'invalid-member-teams')
  const memberTeams = indexMemberTeams(config.memberTeams)
  const teamBookConfigured = config.memberTeams !== undefined
  const organization = { id: config.organization.id, label: config.organization.label }
  const checkpoint = readTrustCheckpoint(dependencies, organization.id)
  const syncedAt = new Date().toISOString()
  const startup = randomBytes(32).toString('hex')
  const db = new DatabaseSync(config.db)
  const transact = operation => transaction(db, operation)
  const enrollmentCodesEnabled = config.developmentEnrollmentCodes === true
  const mobileReports = mobileReportsEnabled()
  try {
    const {
      enrollmentBindings, exceptionBindings, token, store,
      reviewEnrollment, readEnrollmentReviews, enrollmentProof, enrollmentCodes,
    } = reconcile(
      db, config, sites, outages, plannedAssets, enrollmentCandidates, members, rollout, startup,
      scope, transact, enrollmentCodesEnabled, checkpoint, mobileReports,
    )
    const mobileLive = mobileReports
      ? createMobileLive({ db, organizationId: organization.id })
      : null
    const deviceAudits = config.syntheticDeviceAudits === true ? createDeviceAuditStore(db) : null
    const holdContext = { db, organizationId: organization.id, store, scope }
    // A rejected legacy write can still own the writer lock until its savepoint ends.
    const { enrollmentHold, enrollmentHoldHistory } = createEnrollmentHold({
      ...holdContext, transact: operation => transaction(db, operation, 'BEGIN'),
    })
    const { changeEnrollmentHold } = createEnrollmentHold({ ...holdContext, transact })
    const checkActiveBinding = createActiveBindingGuard(db, organization.id)
    const requireInstalled = createInstallationIngressGuard(db, organization.id)
    const enrollmentExceptions = createEnrollmentException(db, organization.id, exceptionBindings)
    const writeConsoleLoginAudit = createConsoleLoginAudit(db, organization.id)
    const readEnrollmentAudit = createEnrollmentAudit(db, organization.id)
    const reviews = createReviews(db, reportState)
    const findActive = db.prepare('SELECT * FROM installation WHERE id = ? AND active = 1')
    const assignments = createAssignments(db, startup, devices, findActive)
    const reports = createReports(db)
    const firstReceipt = createFirstReceipt(db)
    const reportCertificates = createReportCertificates(db)
    const policyObservations = createPolicyObservations(db)
    const reportControl = createReportControl(db, startup)
    const reportLeases = createReportLease(db)
    const reportWatchEvidence = createWatchEvidence(db)
    const reportWatches = createReportWatch(db, reportLeases.finish,
      createWatchAttempts(db, reportLeases.settle), reportWatchEvidence)
    const readReportWatchAudit = createReportWatchAudit(db, organization.id)
    const reportRecovery = createReportRecovery(db, outages)
    const saveRecoveryImpactAudit = createRecoveryImpactAudit(db, organization.id)
    const savePolicyPreviewAudit = createPolicyPreviewAudit(db, organization.id)
    const features = createFeatureStore(db, devices)
    const desktopBuilds = createDesktopBuildStore(db)
    const preflight = createPreflightStore(db)
    const readEnrollment = createEnrollmentReader(db)
    const readRetired = createRetiredReader(db, createRetiredRecovery(db))
    const saveRetiredRecoveryAudit = createRetiredRecoveryAudit(db)
    const checkRetiredRecoveryOrganization = createOrganizationGuard(db, organization.id)
    const bound = `
      SELECT i.id, i.generation, i.fingerprint, i.sequence, i.os, i.version, i.received_at,
        a.site, a.binding, a."group" AS group_label,
        c.suspended AS report_suspended, c.revision AS report_control_revision
      FROM installation AS i
      JOIN assignment AS a ON a.id = i.id AND a.generation = i.generation
      LEFT JOIN report_control AS c ON c.id = i.id AND c.generation = i.generation
      WHERE i.active = 1
    `
    const active = db.prepare(bound)
    const accessLedger = createAccessLedger({
      db, organizationId: organization.id, members, sites, devices, readActive: () => active.all(),
    })
    const suspended = db.prepare(`${bound} AND c.suspended = 1 ORDER BY i.id COLLATE BINARY`)
    const unreported = db.prepare(`${bound} AND i.received_at IS NULL`)
    const findPreviewTargets = db.prepare(`${bound} AND i.id IN (SELECT value FROM json_each(?))`)
    const readPreviewTargets = createPreviewTargets({ db, findPreviewTargets, inScope, assignments, checkActiveBinding, outages })
    const findBound = db.prepare(`${bound} AND i.id = ?`)
    const auditLimit = deviceAudits && Object.getOwnPropertyDescriptor(dependencies, 'auditLimit')
    const auditQueries = deviceAudits && createOperatorAccess({
      db, organizationId: organization.id, scope, findBound, inScope, checkActiveBinding, assignments,
      ...(auditLimit && { auditLimit: Object.hasOwn(auditLimit, 'value') ? auditLimit.value : undefined }),
    })
    const updateReport = db.prepare(`
      UPDATE installation SET sequence = ?, os = ?, version = ?, received_at = ? WHERE id = ?
    `)
    function readControlBinding(id) {
      try {
        return findBound.get(id)
      } catch (error) {
        if (error.code === 'ERR_OUT_OF_RANGE') fail(503, 'unavailable')
        throw error
      }
    }
    function requireReportBinding(fingerprint, { id, generation }) {
      const approved = devices.get(id)
      const saved = approved ? findBound.get(id) : null
      if (!saved || saved.site !== approved.site || !sites.has(saved.site) ||
          saved.generation !== approved.generation ||
          saved.generation !== generation || saved.fingerprint !== approved.fingerprint ||
          saved.fingerprint !== fingerprint) {
        fail(403, 'forbidden')
      }
      checkActiveBinding(saved)
      requireInstalled(saved)
      return saved
    }
    function policyTarget(saved, asOf) {
      if (saved.report_suspended) return null
      if (typeof saved.received_at !== 'string' || !Number.isSafeInteger(saved.sequence) ||
          saved.sequence < 1 || outages.has(saved.site)) {
        return null
      }
      if (typeof asOf !== 'string') return null
      const receivedTime = Date.parse(saved.received_at)
      const asOfTime = Date.parse(asOf)
      const maxTime = 8640000000000000
      if (!Number.isFinite(receivedTime) || !Number.isFinite(asOfTime) ||
          receivedTime < -maxTime || receivedTime > maxTime ||
          asOfTime < -maxTime || asOfTime > maxTime ||
          new Date(receivedTime).toISOString() !== saved.received_at ||
          new Date(asOfTime).toISOString() !== asOf ||
          receivedTime > asOfTime) {
        return null
      }
      if (reportState(saved, asOf, outages.get(saved.site)) !== 'normal') return null
      const assignment = assignments.project(saved.id, true)
      if (!assignment || typeof assignment.editVersion !== 'string' ||
          !/^[0-9a-f]{64}$/.test(assignment.editVersion) ||
          (assignment.group !== null &&
            (typeof assignment.group !== 'object' ||
             typeof assignment.group.id !== 'string' ||
             !/^[0-9a-f]{64}$/.test(assignment.group.id) ||
             assignment.group.siteId !== saved.site))) {
        return null
      }
      return Object.freeze({
        id: saved.id,
        site: saved.site,
        generation: saved.generation,
        binding: saved.binding,
        sequence: saved.sequence,
        groupId: assignment.group?.id ?? null,
        editVersion: assignment.editVersion,
      })
    }
    const verifyStoredReportBinding = createStoredReportBindingVerifier(checkActiveBinding)
    function configuredAdminAuthority() {
      return {
        role: 'admin',
        sites: [...sites.keys()],
        devices: [],
        grants: [],
        version: 0,
        until: null,
        pendingRevocation: false,
      }
    }
    function resolveAuthority(configured, now) {
      if (configured.role === 'admin') return configuredAdminAuthority()
      return accessLedger.resolve(configured, now)
    }
    function validAuthority(authority, now) {
      const roles = new Set(['admin', 'viewer', 'delegate', 'employee'])
      return Boolean(authority) && typeof authority === 'object' && roles.has(authority.role) &&
        Array.isArray(authority.sites) && authority.sites.every(id => typeof id === 'string') &&
        Array.isArray(authority.devices) && authority.devices.every(id => typeof id === 'string') &&
        Array.isArray(authority.grants) && authority.grants.every(id => typeof id === 'string') &&
        Number.isInteger(authority.version) && authority.version >= 0 &&
        (authority.until === null ||
          (typeof authority.until === 'number' && Number.isFinite(authority.until))) &&
        (authority.until === null || authority.until > now) &&
        typeof authority.pendingRevocation === 'boolean'
    }
    function accessFor(configured, authority) {
      const admin = configured.role === 'admin' && authority.role === 'admin'
      const employee = !admin && authority.role === 'employee'
      const delegate = !admin && authority.role === 'delegate'
      const reports = authority.grants.includes('reports')
      const role = admin ? 'admin' : 'viewer'
      const clients = !employee && (!delegate || reports)
      const configuredSites = new Set(configured.sites)
      const allowed = admin
        ? new Set(sites.keys())
        : employee || (delegate && !reports)
          ? new Set()
          : new Set(authority.sites.filter(id => sites.has(id) && configuredSites.has(id)))
      const explicit = authority.version > 0
      const restricted = !admin && (explicit || authority.role === 'delegate' ||
        authority.role === 'employee')
      const revision = createHash('sha256').update(JSON.stringify(restricted ? [
        startup, organization.id, configured.id, configured.issuer, configured.subject,
        configured.role, role, [...allowed].sort(), authority.version, authority.role,
        [...authority.devices].sort(), [...authority.grants].sort(),
      ] : [
        startup, organization.id, configured.id, configured.issuer, configured.subject,
        configured.role, [...allowed].sort(),
      ])).digest('hex')
      return { configured, admin, allowed, revision, role, employee, restricted, explicit, authority, clients }
    }
    function scope(member, now = Date.now()) {
      if (!member) fail(401, 'unauthenticated')
      const configured = members.get(member.id)
      if (!configured || configured.issuer !== member.issuer || configured.subject !== member.subject) {
        fail(403, 'no-membership')
      }
      const authority = resolveAuthority(configured, now)
      if (!validAuthority(authority, now)) fail(403, 'no-membership')
      return accessFor(configured, authority)
    }
    function projectMember(configured, now = Date.now()) {
      const authority = resolveAuthority(configured, now)
      if (!validAuthority(authority, now)) {
        return { configured, admin: false, allowed: new Set() }
      }
      return accessFor(configured, authority)
    }
    const supportPreview = createSupportPreviewAccess(dependencies.resolveSupportPreview, organization.id, scope)
    function inScope(saved, allowed) {
      const device = devices.get(saved.id)
      return device && saved.site === device.site && saved.generation === device.generation &&
        saved.fingerprint === device.fingerprint && allowed.has(saved.site)
    }
    const authorizeFieldRecovery = createFieldRecoveryAuthorization(db)
    const fieldReturn = createFieldReturn(db)
    const readScopedDevices = allowed => active.all().filter(saved => inScope(saved, allowed))
    const trustRollout = createTrustRollout({
      db, organizationId: organization.id, rollout, token, scope, transact, readScopedDevices, checkActiveBinding, outages,
    })
    const relayAlerts = createRelayAlerts({
      db, organizationId: organization.id, members, scope, transact, devices, outages, readScopedDevices, checkActiveBinding,
    })
    const readGroupChanges = createGroupChanges(db, organization.id, readScopedDevices)
    const readGroupPolicy = createGroupPolicyReader(db)
    const receiptHistory = createReceiptHistory(db, organization.id, readScopedDevices)
    const readBatchHistory = createBatchHistory(db, organization.id, readScopedDevices)
    function rows(allowed, asOf, admin, includeGeneration = false) {
      const scoped = readScopedDevices(allowed)
      const metadata = assignments.projectScoped(scoped.map(saved => saved.id), admin)
      return scoped.map(saved => {
        const device = devices.get(saved.id)
        const row = deviceRow(device, sites.get(device.site), saved, asOf, outages.get(device.site), versionTargets)
        const department = admin ? departments.get(saved.id) : undefined
        return {
          ...row, ...metadata.get(saved.id),
          ...(department ? { department: { id: department.id, label: department.label } } : {}),
          ...(includeGeneration ? { generation: saved.generation } : {}),
        }
      })
    }
    function readPolicyReports(ids, allowed, module, asOf) {
      const eligible = findPreviewTargets.all(JSON.stringify(ids))
        .filter(saved => inScope(saved, allowed) && policyObservationEligible(saved, asOf, outages))
        .map(saved => saved.id)
      return policyObservations.readMany(eligible, module)
    }
    const policyChanges = createPolicyChanges(db, outages)
    const readPolicyChanges = (ids, allowed, module, condition, asOf) => policyChanges(
      findPreviewTargets.all(JSON.stringify(ids)).filter(saved => inScope(saved, allowed)), module, condition, asOf,
    )
    const desktopChanges = createDesktopChanges(db)
    const readDesktopChanges = (ids, allowed, condition) => desktopChanges(
      findPreviewTargets.all(JSON.stringify(ids)).filter(saved => inScope(saved, allowed)), condition,
    )
    const preflightChanges = createPreflightChanges(db)
    const readPreflightChanges = (ids, allowed, condition) => preflightChanges(
      findPreviewTargets.all(JSON.stringify(ids)).filter(saved => inScope(saved, allowed)), condition,
    )
    const readMatchingCertificates = (ids, allowed, condition, asOf) => reportCertificates.matching(
      findPreviewTargets.all(JSON.stringify(ids)).filter(saved => inScope(saved, allowed)), condition, asOf,
    )
    const consoleAttention = typeof dependencies.consoleAttention === 'function'
      ? dependencies.consoleAttention : null
    function readAttentionPreflight(ids, allowed) {
      const evidence = new Map()
      if (ids.length === 0) return evidence
      const scoped = findPreviewTargets.all(JSON.stringify(ids)).filter(saved => inScope(saved, allowed))
      if (scoped.length === 0) return evidence
      const snapshots = preflight.readBindings(scoped.map(saved => saved.binding))
      for (const saved of scoped) {
        const snapshot = snapshots.get(saved.binding)
        if (!snapshot || Number(snapshot.sequence) !== saved.sequence) continue
        try {
          const parsed = JSON.parse(snapshot.preflight)
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) &&
              typeof parsed.space === 'string') {
            evidence.set(saved.id, { space: parsed.space })
          }
        } catch {
          // Missing or unreadable evidence is not an inferred error.
        }
      }
      return evidence
    }
    function readAttentionConsole(ids, allowed) {
      const evidence = new Map()
      if (!consoleAttention || ids.length === 0) return evidence
      const scoped = findPreviewTargets.all(JSON.stringify(ids)).filter(saved => inScope(saved, allowed))
      for (const saved of scoped) {
        const error = consoleAttention({
          id: saved.id, generation: saved.generation, site: saved.site,
          binding: saved.binding, sequence: saved.sequence,
        })
        if (typeof error === 'string' && error.length > 0) evidence.set(saved.id, error)
      }
      return evidence
    }
    const readPage = createPageReader(rows, plannedAssets, outages, versionTargets !== null, features.readStatuses,
      readPolicyReports, desktopBuilds.readIds, readPolicyChanges, readDesktopChanges, readMatchingCertificates,
      readPreflightChanges, readGroupPolicy,
      { readPreflight: readAttentionPreflight, readConsoleAttention: readAttentionConsole })
    const latestEnrollmentEvents = db.prepare(`
      SELECT e.id, CAST(e.sequence AS TEXT) AS sequence, e.kind, e.site, e.generation, e.recorded_at
      FROM json_each(?) AS target
      JOIN enrollment_event AS e ON e.sequence = (
        SELECT sequence FROM enrollment_event WHERE id = target.value ORDER BY sequence DESC LIMIT 1
      )
    `)
    const readOnboarding = createOnboardingReader(plannedAssets, outages, devices, allowed =>
      unreported.all().filter(saved => inScope(saved, allowed)), ids =>
      new Map(latestEnrollmentEvents.all(JSON.stringify(ids)).map(event => [event.id, event])),
      readEnrollmentReviews, enrollmentExceptions)
    const serviceRows = db.prepare(`${bound}
      AND a.site = ? AND a."group" IS NOT NULL AND (? IS NULL OR i.id = ?)
      ORDER BY i.id COLLATE BINARY
    `)
    const serviceScope = {
      db, readers: config.serviceReaders, organizationId: organization.id, sites, transact,
      rows: (site, device) => {
        const allowed = new Set([site])
        return serviceRows.all(site, device, device).filter(saved => inScope(saved, allowed))
      },
    }
    const { teamBook, withShareCounts, withActiveGrant } = createTeamBook({
      db, organizationId: organization.id, startup, memberTeams, scope, transact,
      findBound, inScope, assignments, allSites: new Set(sites.keys()), readScopedDevices,
    })
    const liveRooms = createLiveRooms({
      scope,
      isParticipantEligible(id, roomSite, now) {
        const configured = members.get(id)
        if (!configured) return false
        return projectMember(configured, now).allowed.has(roomSite)
      },
    })
    return bindPolicyAuditWrite({
      auditQueries, supportPreview,
      rooms: liveRooms,
      consoleSessionStats: member => liveRooms.consoleSessionStats(member),
      fieldRecovery: createFieldRecovery({
        db, scope, transact, findBound, inScope, reportControl, authorize: authorizeFieldRecovery,
      }),
      fieldRecoveryQueue: createFieldQueue({
        db, scope, transact, devices, authorize: authorizeFieldRecovery,
        readSuspended: allowed => suspended.all().filter(saved => inScope(saved, allowed)),
      }),
      ...createAssetLookup({
        db, organizationId: organization.id, scope, transact, devices, plannedAssets, outages, findBound, inScope,
        firstReceipt,
      }),
      memberScopes: createMemberScopes({
        db, organizationId: organization.id, members, memberTeams, scope, projectMember, transact, findBound,
        inScope, withActiveGrant, readScopedDevices,
      }),
      teamBook,
      ...relayAlerts.readers,
      trustRollout: trustRollout.read,
      teamBookAudit: createTeamBookAudit({ db, organizationId: organization.id, scope, transact }),
      teamDirectory: createTeamDirectory({
        db, scope, transact, organizationId: organization.id, readScopedDevices, checkActiveBinding,
      }),
      ...createLiveSoftware({ db, organizationId: organization.id, requireReportBinding, scope, readScopedDevices, transact }),
      serviceAuditSummary: createServiceAuditSummary({ db, organizationId: organization.id, scope, transact }),
      ...createServiceInventory({ ...serviceScope, targets, readStatuses: features.readStatuses }),
      ...createServicePolicy({ ...serviceScope, outages, readMany: policyObservations.readMany }),
      groupImpact: createGroupImpact({
        ...serviceScope, scope, devices, findActive, findBound, assignments, withShareCounts,
      }),
      ...createServiceWatches({ db, readers: config.serviceReaders, organizationId: organization.id,
        sites, inScope, transact }),
      ...createBatchWatch({ db, scope, inScope, findBound, assignments, reportWatches, transact, outages }),
      watchBatchHistory(member, params) {
        return transact(() => readBatchHistory(scope(member), params))
      },
      enrollmentProof,
      ...enrollmentCodes,
      enrollmentHold, enrollmentHoldHistory, changeEnrollmentHold,
      previewPreflight: createBulkPreflight(db, bound, scope, inScope, assignments, outages,
        operation => transaction(db, operation, 'BEGIN'), targets, desktopBuilds.readIds),
      groupPreflight: createGroupPreflight(db, bound, scope, inScope, outages,
        operation => transaction(db, operation, 'BEGIN')),
      auditConsoleLogin(member, action, otherCount) {
        const { configured } = scope(member)
        transact(() => writeConsoleLoginAudit(configured, action, otherCount))
      },
      me(member) {
        const access = scope(member)
        const {
          configured, admin, allowed, revision, role, employee, restricted, explicit, authority,
        } = access
        const { scoped, enrollmentExceptionSupported } = transaction(db, () => ({
          scoped: rows(allowed, syncedAt, false),
          enrollmentExceptionSupported: employee ? false : enrollmentExceptions.supported(access),
        }), 'BEGIN')
        return {
          organization: { ...organization },
          principal: { id: configured.id, label: configured.label, role },
          permissions: { clients: access.clients, organization: admin },
          scopeRevision: revision,
          ...(!employee && supportPreview?.(member, access) && { supportPreviewSupported: true }),
          ...(auditQueries && admin ? { deviceAuditExportSupported: true } : {}),
          ...(teamBookConfigured && !restricted && (admin || memberTeams.membership.has(configured.id))
            ? { teamBookSupported: true } : {}),
          ...(admin && {
            enrollmentAuditSupported: true, reportWatchAuditSupported: true,
            bulkPreflightSupported: true, batchWatchSupported: true,
            fieldRecoverySupported: true, fieldRecoveryQueueSupported: true,
            queueEscalationSupported: true,
            assetBatchSupported: true, assetBatchFirstReceiptSupported: true,
          }),
          ...(enrollmentExceptionSupported ? {
            enrollmentExceptionSupported: true, onboardingExceptionSupported: true,
            enrollmentExceptionHistorySupported: true, onboardingReasonSupported: true,
            onboardingOwnershipSupported: true,
          } : {}),
          ...(admin && enrollmentBindings.size > 0 ? {
            enrollmentReviewSupported: true, enrollmentProofSupported: true, onboardingReviewSupported: true,
          } : {}),
          ...(admin && enrollmentCodesEnabled && enrollmentBindings.size > 0 ? {
            enrollmentCodeSupported: true, enrollmentCodeSummarySupported: true,
          } : {}),
          ...(restricted && explicit ? {
            duty: {
              role: authority.role,
              version: authority.version,
              until: authority.until,
              grants: [...authority.grants],
              devices: [...authority.devices],
              pendingRevocation: authority.pendingRevocation,
              sites: [...authority.sites],
            },
          } : {}),
          scope: {
            sites: [...allowed].map(id => ({ ...sites.get(id) })),
            groups: [...new Map(scoped.flatMap(row =>
              row.group ? [[row.group.id, row.group]] : [],
            )).values()],
            os: osOptions.map(option => ({ ...option })),
          },
          syncedAt,
        }
      },
      list(member, params) {
        const access = scope(member)
        if (access.employee) fail(403, 'forbidden')
        return transaction(db, () => readPage(access, params), 'BEGIN')
      },
      retired(member, params) {
        if (!params.has('recovery')) {
          return transaction(db, () => readRetired(scope(member), params), 'BEGIN')
        }
        try {
          return transact(() => {
            const access = scope(member)
            const actor = authorizeFieldRecovery(access)
            checkRetiredRecoveryOrganization()
            const page = readRetired(access, params)
            saveRetiredRecoveryAudit(actor, page.items.length)
            return page
          })
        } catch (error) {
          if (error.status) throw error
          fail(503, 'unavailable')
        }
      },
      onboarding(member, params) {
        return transaction(db, () => readOnboarding(scope(member), params),
          params.has('exception') ? 'BEGIN IMMEDIATE' : 'BEGIN')
      },
      groupHealth(member, params) {
        return transaction(db, () =>
          readGroupHealth(scope(member), params, rows, outages, features.readStatuses, readGroupPolicy), 'BEGIN')
      },
      groupChanges(member, params) {
        return transact(() => readGroupChanges(scope(member), params))
      },
      groupRecoveries(member, params) {
        if (!(params instanceof URLSearchParams) || !params.has('impact')) {
          return transaction(db, () =>
            readGroupRecoveries(scope(member), params, readScopedDevices, outages, reportRecovery), 'BEGIN')
        }
        try {
          return transact(() => {
            const access = scope(member)
            const page = readGroupRecoveries(access, params, readScopedDevices, outages, reportRecovery)
            saveRecoveryImpactAudit(access.configured, page)
            return page
          })
        } catch (error) {
          if (error.status) throw error
          fail(503, 'unavailable')
        }
      },
      detail(member, id, includePolicy = false, includePolicyHistory = false, includeDesktopHistory = false,
        includeReportCertificate = false, includePreflightHistory = false, includeFieldReturn = false,
        includeFirstReceipt = false) {
        const access = scope(member)
        if (access.employee) fail(403, 'forbidden')
        const { allowed, revision, admin } = access
        if (includePolicyHistory === true && includePolicy !== true) fail(400, 'invalid-query')
        if (!admin && (includePolicy === true || includeDesktopHistory === true ||
            includeReportCertificate === true || includePreflightHistory === true ||
            includeFieldReturn === true || includeFirstReceipt === true)) fail(403, 'forbidden')
        const approved = devices.get(id)
        return transaction(db, () => {
          const fieldReturnActor = includeFieldReturn === true ? authorizeFieldRecovery(access) : undefined
          const saved = approved && findBound.get(id)
          if (!saved || !inScope(saved, allowed)) fail(404, 'not-found')
          const asOf = new Date().toISOString()
          const outage = outages.get(approved.site)
          const row = deviceRow(approved, sites.get(approved.site), saved, asOf, outage, versionTargets)
          const mobileRole = mobileLive && admin && !saved.report_suspended
            ? mobileLive.read(saved)
            : null
          const recovery = admin && row.reportState === 'normal' && reportRecovery.read(saved, asOf)
          const missing = () => ({ kind: 'missing', reason: 'not-collected', observedAt: null })
          const desktopBuild = desktopBuilds.read(id, approved.site, saved.generation, saved.sequence)
          const reportedFeatures = desktopBuild ? undefined :
            features.read(id, approved.site, approved.generation, saved.sequence)
          const reportedPreflight = preflight.read(id, approved.site, saved.generation, saved.sequence)
          const policyEvidence = includePolicy === true
            ? readPolicyEvidence(saved, asOf, outages, policyObservations.readMany)
            : undefined
          const receivedTime = includePolicyHistory === true ? Date.parse(saved.received_at) : NaN
          const policyContext = Number.isFinite(receivedTime) &&
            new Date(receivedTime).toISOString() === saved.received_at && saved.received_at <= asOf &&
            policyObservationEligible(saved, asOf, outages)
            ? { saved, evidence: policyEvidence }
            : undefined
          const desktopContext = includeDesktopHistory === true
            ? { sequence: saved.sequence, received_at: saved.received_at, desktopBuild }
            : undefined
          const preflightContext = includePreflightHistory === true
            ? {
                sequence: saved.sequence, received_at: saved.received_at,
                os: saved.os, version: saved.version, preflight: reportedPreflight,
              }
            : undefined
          return {
            scopeRevision: revision,
            device: {
              ...row,
              ...assignments.project(id, admin),
              collectionOutage: outage ? { ...outage, site: { ...outage.site } } : null,
              profile: reportedFeatures?.profile ?? missing(),
              capabilities: reportedFeatures?.capabilities ?? [],
              lastError: missing(),
              history: assignments.history(id, asOf, admin),
              ...reports.recent(id, approved.site, saved.generation, admin, policyContext,
                desktopContext, preflightContext),
              ...(reportedFeatures?.frontendBuild && { frontendBuild: reportedFeatures.frontendBuild }),
              ...(desktopBuild && { desktopBuild }),
              ...(reportedPreflight && { preflight: reportedPreflight }),
              ...(recovery && { reportRecovery: recovery }),
              ...(mobileRole && { mobileRole }),
              ...(policyEvidence && { policyEvidence }),
              ...(includeReportCertificate === true && { reportCertificate: reportCertificates.read(saved, asOf) }),
              ...(includeFieldReturn === true && { fieldReturn: fieldReturn.read(saved, fieldReturnActor) }),
              ...(includeFirstReceipt === true && { firstReceipt: firstReceipt.read(saved) }),
              ...(admin && {
                enrollment: readEnrollment(id, saved.generation, allowed),
                reportControl: reportControl.read(saved),
                reportWatchSupported: true,
              }),
            },
          }
        }, includeFieldReturn === true ? 'BEGIN IMMEDIATE' : 'BEGIN')
      },
      assign(member, body, operationId) {
        return transaction(db, () => assignments.assign(scope(member), body, operationId))
      },
      previewPolicy(member, body, includeObservation = false) {
        try {
          return transact(() => {
            const access = scope(member)
            const page = previewPolicy(
              access, body, ids => readPreviewTargets(ids, access, includeObservation),
              includeObservation ? policyObservations.readMany : undefined,
            )
            savePolicyPreviewAudit(access.configured, page, includeObservation)
            return page
          })
        } catch (error) {
          if (error.status) throw error
          fail(503, 'unavailable')
        }
      },
      receipts(member, params) {
        const access = scope(member)
        return transaction(db, () => receiptHistory.list(access, params))
      },
      receipt(member, operationId) {
        const access = scope(member)
        return transaction(db, () => {
          const result = assignments.receipt(access, operationId)
          receiptHistory.audit(access, 'detail', operationId, 1)
          return result
        })
      },
      siteReviewQueue(member, params, includeChanges, includeEscalation) {
        if (includeEscalation !== true) {
          return transaction(db, () => reviews.queue(scope(member), params, includeChanges), 'BEGIN')
        }
        try {
          return transaction(db, () => reviews.queue(scope(member), params, includeChanges, true))
        } catch (error) {
          if (error.code?.startsWith('ERR_SQLITE') || error.code === 'SQLITE_BUSY') fail(503, 'unavailable')
          throw error
        }
      },
      siteReview(member, siteId, includeHistory) {
        return transaction(db, () => {
          const access = scope(member)
          return includeHistory === true ? reviews.read(access, siteId, true) : reviews.read(access, siteId)
        }, 'BEGIN')
      },
      reviewSite(member, siteId, body, includeHistory) {
        return transaction(db, () => {
          const access = scope(member)
          return includeHistory === true ? reviews.write(access, siteId, body, true) : reviews.write(access, siteId, body)
        })
      },
      controlReport(member, id, body, expectedEditVersion) {
        return transaction(db, () => {
          const { configured, admin, allowed } = scope(member)
          if (!admin) fail(403, 'forbidden')
          const saved = isDeviceId(id) && readControlBinding(id)
          if (!saved || !inScope(saved, allowed)) fail(404, 'not-found')
          checkActiveBinding(saved)
          if (expectedEditVersion !== undefined && assignments.project(id, true).editVersion !== expectedEditVersion) {
            fail(409, 'stale-assignment')
          }
          const { control, verify } = reportControl.write(saved, configured.id, body)
          if (control.suspended) reportWatches.suspended(saved, control.events[0].recordedAt)
          else fieldReturn.resume(saved, control.events[0].recordedAt)
          reportRecovery.remove(saved.binding)
          const verified = verify()
          verifyStoredReportBinding({
            ...saved,
            report_suspended: Number(control.suspended),
            report_control_revision: (saved.report_control_revision ?? 0) + 1,
          }, readControlBinding(saved.id))
          return verified
        })
      },
      enrollmentAudit(member, params) {
        const access = scope(member)
        const { page, error } = transaction(db, () => readEnrollmentAudit(access, params))
        if (error) fail(400, error)
        return page
      },
      enrollmentException(member, id, body) {
        return transact(() => enrollmentExceptions.access(scope(member), id, body))
      },
      enrollmentExceptionHistory(member, id) {
        return transact(() => enrollmentExceptions.history(scope(member), id))
      },
      enrollmentReview(member, id, body) {
        return transaction(db, () => reviewEnrollment(scope(member), id, body),
          body === undefined ? 'BEGIN' : 'BEGIN IMMEDIATE')
      },
      reportWatchAudit(member, id, params) {
        const access = scope(member)
        if (!access.admin) fail(403, 'forbidden')
        const { page, error } = transaction(db, () => {
          const saved = isDeviceId(id) && findBound.get(id)
          if (!saved || !inScope(saved, access.allowed)) fail(404, 'not-found')
          return readReportWatchAudit(access, saved, reportControl.read(saved).revision, params)
        })
        if (error) fail(400, error)
        return page
      },
      reportWatch(member, id, body, includeAttempts, job, includeWatchEvidence = false) {
        const result = transaction(db, () => {
          const { configured, admin, allowed } = scope(member)
          if (!admin) fail(403, 'forbidden')
          const saved = isDeviceId(id) && findBound.get(id)
          if (!saved || !inScope(saved, allowed)) fail(404, 'not-found')
          const revision = reportControl.read(saved).revision
          if (job === undefined || body === undefined) {
            const value = reportWatches.request(saved, configured, revision, body, includeAttempts)
            if (includeWatchEvidence !== true || value === null) return value
            return { ...value, watchEvidence: reportWatchEvidence.read(saved, value.watch) }
          }
          checkActiveBinding(saved)
          const fields = parseConsoleJob(job, body)
          if (body.revision !== revision || fields.requestedRevision !== revision) {
            fail(409, 'stale-watch')
          }
          if (fields.editVersion !== null) {
            const current = assignments.project(saved.id, true)
            if (!current || current.editVersion !== fields.editVersion) fail(409, 'stale-edit')
          }
          const value = reportWatches.request(saved, configured, revision, body, includeAttempts)
          if (value === null) return null
          const cancel = fields.kind === 'cancel'
          recordConsoleJobReceipt(db, {
            operationId: body.operationId,
            cancel,
            actor: actorHash(configured),
            kind: fields.kind,
            parentOperationId: fields.parentOperationId,
            requestedRevision: fields.requestedRevision,
            editVersion: fields.editVersion,
            id: saved.id,
            generation: saved.generation,
            binding: saved.binding,
            site: saved.site,
            fingerprint: saved.fingerprint,
            recordedAt: cancel
              ? (value.watch?.finishedAt ?? value.watch?.startedAt ?? new Date().toISOString())
              : (value.watch?.startedAt ?? new Date().toISOString()),
          })
          if (includeWatchEvidence !== true) return value
          return { ...value, watchEvidence: reportWatchEvidence.read(saved, value.watch) }
        })
        // Time-based transitions and their audits commit even when the command conflicts.
        if (result === null) fail(409, 'stale-watch')
        return result
      },
      consoleJobReceipt(member, id, operationId, cancel = false) {
        return transaction(db, () => {
          const { configured, admin, allowed } = scope(member)
          if (!admin) fail(403, 'forbidden')
          const saved = isDeviceId(id) && findBound.get(id)
          if (!saved || !inScope(saved, allowed)) fail(404, 'not-found')
          checkActiveBinding(saved)
          if (typeof operationId !== 'string' || (cancel !== false && cancel !== true)) return null
          return readConsoleJobReceipt(db, {
            operationId,
            cancel,
            actor: actorHash(configured),
            id: saved.id,
            generation: saved.generation,
            binding: saved.binding,
            site: saved.site,
            fingerprint: saved.fingerprint,
          })
        }, 'BEGIN')
      },
      consoleDevice(member, id) {
        const access = scope(member)
        if (access.employee) fail(403, 'forbidden')
        const { allowed } = access
        return transaction(db, () => {
          const saved = isDeviceId(id) && findBound.get(id)
          if (!saved || !inScope(saved, allowed)) fail(404, 'not-found')
          checkActiveBinding(saved)
          return Object.freeze({
            id: saved.id,
            site: saved.site,
            generation: saved.generation,
            binding: saved.binding,
            sequence: saved.sequence,
            hasReport: saved.received_at !== null,
            suspended: Boolean(saved.report_suspended),
          })
        }, 'BEGIN')
      },
      employeeDevices(member) {
        const access = scope(member)
        if (!access.employee || !access.explicit) fail(403, 'forbidden')
        return transaction(db, () => {
          const now = Date.now()
          const asOf = new Date(now).toISOString()
          const authority = accessLedger.resolve(member, now)
          if (!authority || authority.role !== 'employee' || !Number.isInteger(authority.version) ||
              authority.version < 1 ||
              !Array.isArray(authority.sites) || !authority.sites.every(id => typeof id === 'string') ||
              !Array.isArray(authority.devices) || !authority.devices.every(id => typeof id === 'string')) {
            fail(403, 'forbidden')
          }
          const allowed = new Set(authority.sites.filter(id =>
            sites.has(id) && access.configured.sites.includes(id)))
          const pinned = new Set(authority.devices)
          const items = active.all()
            .filter(saved => pinned.has(saved.id) && inScope(saved, allowed) &&
              saved.generation === devices.get(saved.id).generation)
            .map(saved => {
              const device = devices.get(saved.id)
              const site = sites.get(device.site)
              const row = deviceRow(device, site, saved, asOf, outages.get(device.site), versionTargets)
              return {
                id: saved.id,
                name: row.name ?? device.name,
                site: { id: site.id, label: site.label },
                generation: saved.generation,
                os: row.os,
                version: row.version,
                reportState: row.reportState,
                lastReportAt: row.lastReportAt,
              }
            })
          items.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
          return { items }
        }, 'BEGIN')
      },
      consoleAccess(member, action, payload, now) {
        const at = now === undefined ? Date.now() : now
        scope(member, at)
        return transact(() => accessLedger.execute(member, action, payload, at))
      },
      pendingAccessAudits(organizationId, limit) {
        return accessLedger.pendingAccessAudits(organizationId, limit)
      },
      acknowledgeAccessAudits(organizationId, items) {
        return accessLedger.acknowledgeAccessAudits(organizationId, items)
      },
      consoleAuthority(member) {
        if (!member) fail(401, 'unauthenticated')
        return accessLedger.resolve(member, Date.now())
      },
      consoleBinding(id, generation, fingerprint) {
        return transaction(db, () => {
          const saved = requireReportBinding(fingerprint, { id, generation })
          return Object.freeze({
            id: saved.id,
            site: saved.site,
            generation: saved.generation,
            binding: saved.binding,
            sequence: saved.sequence,
            hasReport: saved.received_at !== null,
            suspended: Boolean(saved.report_suspended),
          })
        }, 'BEGIN')
      },
      consolePolicyBinding(id, generation, fingerprint) {
        return transaction(db, () => {
          const saved = requireReportBinding(fingerprint, { id, generation })
          if (!inScope(saved, sites) || saved.report_suspended) fail(403, 'forbidden')
          const target = policyTarget(saved, new Date().toISOString())
          if (!target) fail(403, 'forbidden')
          return target
        }, 'BEGIN')
      },
      consolePolicyTargets(member, scopeRevision) {
        const access = scope(member)
        if (!access.admin) fail(403, 'forbidden')
        if (access.revision !== scopeRevision) fail(409, 'stale-scope')
        return transaction(db, () => {
          const asOf = new Date().toISOString()
          const targets = new Map()
          for (const saved of active.all()) {
            if (!inScope(saved, access.allowed)) continue
            try {
              checkActiveBinding(saved)
              requireInstalled(saved)
            } catch (error) {
              if (error?.status === 403 || error?.status === 409) continue
              throw error
            }
            const target = policyTarget(saved, asOf)
            if (target) targets.set(saved.id, target)
          }
          return targets
        }, 'BEGIN')
      },
      reportReadiness(fingerprint, body) {
        validateReadiness(body)
        return transaction(db, () => {
          const saved = requireReportBinding(fingerprint, body)
          return {
            state: readinessState(saved, body.localSequence),
            hasReport: saved.received_at !== null,
            collectionOutage: outages.has(saved.site),
          }
        }, 'BEGIN')
      },
      reportLease(fingerprint, body) {
        validateReportLease(body)
        return transact(() => {
          const saved = requireReportBinding(fingerprint, body)
          if (saved.report_suspended) fail(403, 'forbidden')
          const now = new Date().toISOString()
          try {
            const result = reportLeases.request(saved, body, now)
            reportWatches.settle(saved, now)
            return result
          } finally {
            verifyStoredReportBinding(saved, findBound.get(saved.id))
          }
        })
      },
      mobileReport(fingerprint, body) {
        if (!mobileLive) fail(404, 'not-found')
        if (!validMobileReport(body)) fail(400, 'invalid-report')
        return reportTransaction(transact, () => {
          const saved = requireReportBinding(fingerprint, { id: body.deviceId, generation: body.generation })
          if (saved.report_suspended) fail(403, 'forbidden')
          if (body.organizationId !== organization.id || body.siteId !== saved.site) fail(403, 'forbidden')
          return mobileLive.ingest(saved, body)
        })
      },
      report(fingerprint, body, certificateExpiresAt) {
        validateReport(body)
        return reportTransaction(transact, () => {
          const saved = requireReportBinding(fingerprint, body)
          if (saved.report_suspended) fail(403, 'forbidden')
          if (body.sequence <= saved.sequence) fail(409, 'invalid-sequence')
          const verifyFirstReceipt = saved.received_at !== null ? firstReceipt.preserve(saved) : undefined
          const receivedAt = new Date().toISOString()
          const verifyTrustReport = trustRollout.write(saved, body, receivedAt)
          fieldReturn.beforeReport(saved)
          const { binding } = saved
          const recheckRecovery = reportRecovery.write(saved, body.sequence, receivedAt)
          requireReportWrite(updateReport.run(body.sequence, body.os, body.version, receivedAt, body.id))
          const verifyRelayReport = relayAlerts.write(saved, body, receivedAt)
          reportCertificates.write(binding, body.sequence, receivedAt, certificateExpiresAt)
          const reportedFeatures = Object.hasOwn(body, 'features') ? body.features : undefined
          const observation = Object.hasOwn(body, 'policyObservation') ? body.policyObservation : undefined
          const desktopBuild = Object.hasOwn(body, 'desktopBuild') ? body.desktopBuild : undefined
          const reportedPreflight = Object.hasOwn(body, 'preflight') ? body.preflight : undefined
          reports.write(binding, body.sequence, receivedAt, body.os, body.version,
            reportedFeatures?.modules, observation, desktopBuild, reportedPreflight)
          fieldReturn.report(saved, body.sequence, receivedAt)
          features.write(binding, body.sequence, reportedFeatures,
            Object.hasOwn(body, 'frontendBuild') ? body.frontendBuild : undefined)
          desktopBuilds.write(binding, body.sequence, desktopBuild)
          preflight.write(binding, body.sequence, reportedPreflight)
          policyObservations.write(binding, body.sequence, observation)
          reportWatches.received(saved, body.sequence, receivedAt)
          if (saved.received_at === null) firstReceipt.write(saved, body.sequence, receivedAt)
          recheckRecovery?.()
          const stored = findBound.get(body.id)
          verifyStoredReportBinding(saved, stored)
          if (stored.sequence !== body.sequence || stored.received_at !== receivedAt ||
              stored.os !== body.os || stored.version !== body.version) {
            fail(503, 'unavailable')
          }
          const certificate = reportCertificates.read(stored, receivedAt)
          if (certificateExpiresAt === undefined ? certificate !== null : certificate?.expiresAt !== certificateExpiresAt) {
            fail(503, 'unavailable')
          }
          preflight.verify(binding, body.sequence, receivedAt, body.os, body.version, reportedPreflight)
          verifyFirstReceipt?.()
          verifyRelayReport()
          verifyTrustReport?.()
          return { accepted: true }
        })
      },
      close() {
        auditQueries?.close()
        db.close()
      },
    }, { db, deviceAudits, organization, requireReportBinding, write: operation => reportTransaction(transact, operation) })
  } catch (error) {
    db.close()
    throw error
  }
}
