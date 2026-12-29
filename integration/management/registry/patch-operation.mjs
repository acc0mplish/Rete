import { createPatchOperationJournal } from './patch-operation-journal.mjs'
import { activityOf, inspectPatchOperation, reviewPatchOperation, validatedReport } from './patch-operation-review.mjs'
import { exactFields, isGeneration, isSoftwareFixtureId, isSoftwareVersion } from './software-snapshot.mjs'
import { fail } from './validation.mjs'

const scopeFields = ['organizationId', 'scopeRevision', 'approvalRevision', 'deviceId', 'productId']

function scopeQuery(input, extra) {
  if (!exactFields(input, [...scopeFields, ...extra]) ||
      !scopeFields.every(key => isSoftwareFixtureId(input[key])) || !isGeneration(input.generation)) {
    fail(400, 'invalid-query')
  }
  return Object.fromEntries(scopeFields.map(key => [key, input[key]]))
}

function keys(query, generation) {
  const installation = [query.organizationId, query.deviceId, generation]
  return {
    installation: JSON.stringify(installation),
    target: JSON.stringify([...installation, query.productId]),
  }
}

function present(attempt, activity) {
  return { ...attempt, activity, reboot: 'deferred' }
}

// All callbacks are synchronous, trusted synthetic fixture adapters.
export function createPatchOperation({ db, scope, lookupScoped, now, maxAgeMs, applyFixture, readFixture }) {
  if (typeof applyFixture !== 'function' || typeof readFixture !== 'function') {
    throw new TypeError('fixture callbacks required')
  }
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) throw new TypeError('invalid freshness window')
  const journal = createPatchOperationJournal(db)
  const inspect = (principal, query, asOf = now(), lookup = lookupScoped) =>
    inspectPatchOperation({ scope, lookupScoped: lookup, now: () => asOf, maxAgeMs }, principal, query)

  function authorize(record, query, generation) {
    if (record.generation !== generation) fail(409, 'generation-mismatch')
    if (record.allowed !== true || !record.allowedProducts?.has?.(query.productId)) fail(404, 'not-found')
  }

  function run(principal, input, retry) {
    const query = scopeQuery(input, ['generation', 'targetVersion', ...(retry ? ['retryOf'] : [])])
    const { generation, targetVersion } = input
    const retryOf = retry ? input.retryOf : null
    if (!isSoftwareVersion(targetVersion) || (retry && !isGeneration(retryOf))) fail(400, 'invalid-query')
    const startedAt = now()
    const { record, posture, report } = inspect(principal, query, startedAt)
    if (record.generation !== generation) fail(409, 'generation-mismatch')
    if (posture.status === 'unknown') fail(409, posture.reason)
    if (!record.baseline.versions.includes(targetVersion)) fail(409, 'target-not-approved')
    if (!report) fail(409, 'report-order-unavailable')

    const { installation, target } = keys(query, generation)
    const detail = {
      ...query, generation, targetVersion, retryOf, siteId: record.siteId, startedAt,
      beforeSequence: report.sequence, beforeObservedAt: report.observedAt,
      beforeVersion: report.version, reportVersion: null, reportSequence: null, reportObservedAt: null,
      fixtureVersion: null, reason: 'fixture-apply-unconfirmed',
    }
    const attemptId = journal.transaction(() => {
      const last = journal.latest(target)
      if (last?.inProgress) fail(409, 'attempt-in-progress')
      if (retry) {
        if (last?.attemptId !== retryOf || !['failed', 'unknown'].includes(last.status) ||
            last.siteId !== detail.siteId) fail(409, 'retry-not-current')
      } else if (last && last.status !== 'compliant') {
        fail(409, 'retry-required')
      }
      if (last && (report.sequence <= Math.max(last.reportSequence ?? 0, last.beforeSequence) ||
          report.observedAt <= Math.max(last.reportObservedAt ?? 0, last.beforeObservedAt))) fail(409, 'attempt-report-not-newer')
      if (!journal.acceptReport(installation, report, retry)) fail(409, 'report-reordered')
      return journal.begin(target, detail)
    })

    const fixtureTarget = Object.freeze({
      ...query, generation, siteId: detail.siteId, attemptId, targetVersion,
    })
    let applyOutcome = 'unknown'
    let fixtureVersion = null
    try {
      const applied = applyFixture(fixtureTarget)
      if (applied === false) applyOutcome = 'failed'
      if (applied === true) applyOutcome = 'applied'
    } catch {
      // A callback can throw after writing. Its result is uncertain.
    }
    if (applyOutcome === 'applied') {
      try {
        const version = readFixture(fixtureTarget)
        if (isSoftwareVersion(version)) fixtureVersion = version
      } catch {
        // A missing read cannot establish verification.
      }
    }

    let current = null
    let denial
    let terminalReport = null
    try {
      const asOf = now()
      const checked = inspect(principal, query, asOf, request => {
        const row = lookupScoped(request)
        // Validate the installation independently of a changed approval revision.
        if (row?.organizationId === query.organizationId && row.deviceId === query.deviceId &&
            request.allowed.has(row.siteId) && row.siteId === detail.siteId && row.generation === generation) {
          terminalReport = validatedReport(row, query, asOf)
        }
        return row
      })
      authorize(checked.record, query, generation)
      if (checked.record.siteId !== detail.siteId) fail(404, 'not-found')
      current = checked
    } catch (error) {
      denial = error
    }
    const terminal = journal.transaction(() => {
      const ordered = !!current?.report && journal.acceptReport(installation, current.report)
      if (terminalReport && !ordered) journal.spendReport(installation, terminalReport)
      const review = reviewPatchOperation({ current, before: report, startedAt, applyOutcome, fixtureVersion, ordered, targetVersion })
      const observed = ordered ? current.report : null
      const result = {
        ...detail, fixtureVersion, reason: review.reason,
        reportVersion: current?.posture.status === 'unknown' ? null : observed?.version ?? null,
        reportSequence: terminalReport ? Math.max(report.sequence, terminalReport.sequence) : null,
        reportObservedAt: terminalReport ? Math.max(report.observedAt, terminalReport.observedAt) : null,
      }
      journal.finish(attemptId, review.status, result)
      return { ...result, attemptId, status: review.status, inProgress: false }
    })
    // Commit uncertainty before denying delivery so authorized retries remain possible.
    if (!current) {
      if (denial?.status === 403) fail(403, 'forbidden')
      if (denial?.code === 'approval-changed') fail(409, 'approval-changed')
      if (denial?.code === 'generation-mismatch') fail(409, 'generation-mismatch')
      fail(404, 'not-found')
    }
    return present(terminal, activityOf(current.record))
  }

  return {
    start: (principal, input) => run(principal, input, false),
    retry: (principal, input) => run(principal, input, true),
    read(principal, input) {
      const query = scopeQuery(input, ['generation', 'attemptId'])
      if (!isGeneration(input.attemptId)) fail(400, 'invalid-query')
      const { record } = inspect(principal, query)
      authorize(record, query, input.generation)
      const { target } = keys(query, input.generation)
      const attempt = journal.read(input.attemptId, target)
      if (!attempt || attempt.siteId !== record.siteId) fail(404, 'not-found')
      return present(attempt, activityOf(record))
    },
  }
}
