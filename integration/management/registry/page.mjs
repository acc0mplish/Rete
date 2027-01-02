import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  attentionEligible, attentionFeatures, attentionPolicyModules, policyMismatchOf,
  preflightDiskLow, projectAttentionReasons,
} from './attention.mjs'
import { reportState } from './bulk-preflight.mjs'
import { featureStatuses, validFeatureQuery } from './features.mjs'
import { reportKey } from './group-health.mjs'
import { policyComparison } from './group-policy.mjs'
import { isPolicyChangeCondition, isPolicyComparisonCondition, validPolicyReport } from './policy-filter.mjs'
import { collectSiteDiagnostics } from './site-diagnostics.mjs'
import { fail, isDeviceId } from './validation.mjs'
import { versionStates } from './versions.mjs'

const states = ['normal', 'delayed', 'long-unreported', 'never-reported', 'pending']
const queryKeys = new Set([
  'q', 'site', 'group', 'os', 'status', 'reportMode', 'versionState', 'feature', 'featureStatus',
  'sort', 'direction', 'cursor', 'limit', 'policyReport', 'assignmentGap', 'versionSource', 'desktopChange',
  'preflightChange', 'certificateState', 'attention',
])
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
const cursorLifetime = 5 * 60_000

export function validReportMode(mode) {
  return mode === null || mode === 'accepting' || mode === 'suspended'
}

export function validAttentionMode(mode) {
  return mode === null || mode === 'summary' || mode === 'only'
}

export function validVersionSource(source) {
  return source === null || ['desktop', 'other', 'unreported'].includes(source)
}

export function validDesktopChange(change) {
  return change === null || ['version', 'profile', 'terminal', 'microphone', 'incomparable'].includes(change)
}

export function validPreflightChange(change) {
  return change === null || ['space', 'windows', 'macos', 'linux', 'restart', 'incomparable'].includes(change)
}

export function validCertificateState(state) {
  return state === null || ['expired', 'soon', 'later', 'unknown', 'missing'].includes(state)
}

export function validAssignmentGap(gap) {
  return gap === null || ['group', 'owner', 'tags', 'any'].includes(gap)
}

function matchesAssignmentGap(row, gap) {
  if (gap === undefined) return true
  const groupMissing = row.group === null
  const ownerMissing = row.owner === null
  const tagsMissing = Array.isArray(row.tags) && row.tags.length === 0
  switch (gap) {
    case 'group': return groupMissing
    case 'owner': return ownerMissing
    case 'tags': return tagsMissing
    case 'any': return groupMissing || ownerMissing || tagsMissing
  }
}

function reportModeOf(row) {
  return row.reportSuspended === true ? 'suspended' : 'accepting'
}

function parseQuery(params, hasVersionTargets) {
  const seen = new Set()
  for (const [key] of params) {
    if (!queryKeys.has(key) || seen.has(key)) fail(400, 'invalid-query')
    seen.add(key)
  }

  const q = params.get('q') ?? ''
  const site = params.get('site')
  const group = params.get('group')
  const os = params.get('os')
  const status = params.get('status')
  const reportMode = params.get('reportMode')
  const policyReport = params.get('policyReport')
  const assignmentGap = params.get('assignmentGap')
  const versionState = params.get('versionState')
  const versionSource = params.get('versionSource')
  const desktopChange = params.get('desktopChange')
  const preflightChange = params.get('preflightChange')
  const certificateState = params.get('certificateState')
  const attention = params.get('attention')
  const feature = params.get('feature')
  const featureStatus = params.get('featureStatus')
  const sort = params.get('sort') ?? 'name'
  const direction = params.get('direction') ?? 'asc'
  const cursor = params.get('cursor')
  const limit = params.get('limit') ?? '50'
  if (q.length > 256 || site === '' ||
      (group !== null && !isDeviceId(group)) ||
      (os !== null && !['windows', 'macos', 'linux', 'unknown'].includes(os)) ||
      (status !== null && !states.includes(status)) ||
      !validReportMode(reportMode) ||
      !validVersionSource(versionSource) ||
      !validDesktopChange(desktopChange) ||
      !validPreflightChange(preflightChange) ||
      !validCertificateState(certificateState) ||
      !validAttentionMode(attention) ||
      !validPolicyReport(policyReport) ||
      !validAssignmentGap(assignmentGap) ||
      (versionState !== null && (!hasVersionTargets || !versionStates.includes(versionState))) ||
      !validFeatureQuery(feature, featureStatus) ||
      !['name', 'lastReportAt', 'version', 'os', 'group', 'status'].includes(sort) ||
      !['asc', 'desc'].includes(direction) ||
      !/^(?:[1-9][0-9]?|100)$/.test(limit)) {
    fail(400, 'invalid-query')
  }
  return {
    q: q.trim().normalize('NFC').toLowerCase(), site, group, os, status, sort, direction, limit: Number(limit), cursor,
    ...(versionState === null ? {} : { versionState }),
    ...(policyReport === null ? {} : { policyReport }),
    ...(assignmentGap === null ? {} : { assignmentGap }),
    ...(desktopChange === null ? {} : { desktopChange }),
    ...(preflightChange === null ? {} : { preflightChange }),
    ...(certificateState === null ? {} : { certificateState }),
    ...(attention === null ? {} : { attention }),
    reportMode, feature, featureStatus, versionSource,
  }
}

function binaryCompare(left, right) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function sortValueFor(row, sort) {
  switch (sort) {
    case 'lastReportAt': return row.lastReportAt
    case 'version': return row.version
    case 'os': return row.os ?? 'unknown'
    case 'group': return row.group?.label ?? null
    case 'status': return row.reportState
    default: return row.name
  }
}

function sortValueMissing(row, sort) {
  switch (sort) {
    case 'lastReportAt': return (row.lastReportAt ?? null) === null
    case 'version': return (row.os ?? 'unknown') === 'unknown'
    case 'os': return (row.os ?? 'unknown') === 'unknown'
    case 'group': return (row.group?.label ?? null) === null
    default: return false
  }
}

function compareRows(left, right, { sort, direction }) {
  const leftMissing = sortValueMissing(left, sort)
  const rightMissing = sortValueMissing(right, sort)
  if (leftMissing !== rightMissing) return leftMissing ? 1 : -1
  let order = 0
  if (!leftMissing || sort === 'version') {
    const compare = sort === 'lastReportAt' || sort === 'status' ? binaryCompare : collator.compare
    order = compare(sortValueFor(left, sort), sortValueFor(right, sort))
  }
  return order * (direction === 'asc' ? 1 : -1) || binaryCompare(left.id, right.id)
}

function matchesSearch(q, values) {
  return q === '' || values.some(value => value?.normalize('NFC').toLowerCase().includes(q))
}

export function createPageReader(rows, plannedAssets, outages, hasVersionTargets, readFeatureStatuses,
  readPolicyReports, readDesktopBuildIds, readPolicyChanges, readDesktopChanges, readMatchingCertificates,
  readPreflightChanges, readGroupPolicy, attentionContext = {}) {
  const key = randomBytes(32)
  const sign = payload => createHmac('sha256', key).update(payload).digest()
  const readAttentionPreflight = attentionContext.readPreflight ?? (() => new Map())
  const readConsoleAttention = attentionContext.readConsoleAttention ?? (() => new Map())

  function queryBinding(revision, query) {
    return createHash('sha256').update(JSON.stringify([revision, query])).digest('hex')
  }

  function writeCursor(binding, asOf, offset, snapshot) {
    const payload = Buffer.from(JSON.stringify([binding, asOf, offset, snapshot])).toString('base64url')
    return `${payload}.${sign(payload).toString('base64url')}`
  }

  function readCursor(cursor, binding, now) {
    if (cursor.length > 512 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(cursor)) {
      fail(400, 'cursor-expired')
    }
    const [payload, signature] = cursor.split('.')
    const expected = sign(payload)
    const received = Buffer.from(signature, 'base64url')
    if (!timingSafeEqual(expected, received) || received.toString('base64url') !== signature) {
      fail(400, 'cursor-expired')
    }
    const [savedBinding, asOf, offset, snapshot] = JSON.parse(Buffer.from(payload, 'base64url'))
    const timestamp = Date.parse(asOf)
    if (savedBinding !== binding || timestamp > now || now - timestamp > cursorLifetime) {
      fail(400, 'cursor-expired')
    }
    return { asOf, offset, snapshot }
  }

  return ({ revision, allowed, admin }, params) => {
    const { cursor, ...query } = parseQuery(params, hasVersionTargets)
    const { certificateState, preflightChange } = query
    const [policyModule, policyCondition] = query.policyReport?.split(':') ?? []
    const comparePolicy = isPolicyComparisonCondition(policyCondition)
    const hasSelectionCursor = certificateState !== undefined || preflightChange !== undefined || comparePolicy
    if (!admin && (query.policyReport !== undefined || query.assignmentGap !== undefined ||
        query.desktopChange !== undefined || hasSelectionCursor)) fail(403, 'forbidden')
    const now = Date.now()
    const currentTime = new Date(now).toISOString()
    const binding = queryBinding(revision, query)
    const previous = cursor === null ? null : readCursor(cursor, binding, now)
    const asOf = previous?.asOf ?? new Date(now).toISOString()
    const offset = previous?.offset ?? 0
    const siteAndGroupRows = rows(allowed, asOf, admin, query.attention !== undefined).filter(row =>
      (query.site === null || row.site.id === query.site) &&
      (query.group === null || row.group?.id === query.group),
    )
    let attentionAssessment = null
    let attentionTotal = 0
    let attentionUnknown = 0
    if (query.attention !== undefined) {
      const attentionBase = [...new Map(siteAndGroupRows.filter(row =>
        (query.os === null || row.os === query.os) &&
        matchesSearch(query.q, [
          row.name, row.id, row.version, row.alias, row.group?.label, row.owner, ...(row.tags ?? []),
        ]),
      ).map(row => [row.id, row])).values()]
      attentionAssessment = new Map()
      const eligibleIds = []
      for (const row of attentionBase) {
        const currentState = reportState({ received_at: row.lastReportAt }, currentTime)
        if (attentionEligible({ ...row, reportState: currentState }, outages, asOf)) {
          eligibleIds.push(row.id)
        } else {
          attentionAssessment.set(row.id, { unknown: true, reasons: [] })
          attentionUnknown++
        }
      }
      const permissionRequired = new Set()
      const policyMismatch = new Set()
      let preflightEvidence = new Map()
      let consoleErrors = new Map()
      if (eligibleIds.length > 0) {
        for (const feature of attentionFeatures) {
          const statuses = readFeatureStatuses(eligibleIds, feature)
          for (const id of eligibleIds) {
            if (statuses.get(id) === 'permission-required') permissionRequired.add(id)
          }
        }
        for (const module of attentionPolicyModules) {
          const reported = readPolicyReports(eligibleIds, allowed, module, asOf)
          for (const id of eligibleIds) {
            if (policyMismatchOf(reported.get(id))) policyMismatch.add(id)
          }
        }
        preflightEvidence = readAttentionPreflight(eligibleIds, allowed)
        consoleErrors = readConsoleAttention(eligibleIds, allowed)
      }
      for (const row of attentionBase) {
        if (attentionAssessment.has(row.id)) continue
        const reasons = projectAttentionReasons({
          row,
          policyMismatch: policyMismatch.has(row.id),
          permissionRequired: permissionRequired.has(row.id),
          diskLow: preflightDiskLow(preflightEvidence.get(row.id)),
          updateError: consoleErrors.get(row.id) ?? null,
        })
        attentionAssessment.set(row.id, { unknown: false, reasons })
        if (reasons.length > 0) attentionTotal++
      }
    }
    const groupSites = query.group === null ? null : new Set(siteAndGroupRows.map(row => row.site.id))
    const collection = []
    for (const [id, outage] of outages) {
      if (allowed.has(id) && (query.site === null || query.site === id) &&
          (groupSites === null || groupSites.has(id))) {
        collection.push({ ...outage, site: { ...outage.site } })
      }
    }
    let sourceScope = siteAndGroupRows.filter(row =>
      (query.os === null || row.os === query.os) &&
      matchesAssignmentGap(row, query.assignmentGap) &&
      matchesSearch(query.q, [
        row.name, row.id, row.version, row.alias, row.group?.label, row.owner, ...(row.tags ?? []),
      ]),
    )
    let policyComparisonEvidence
    let policyChangeEvidence
    if (policyModule !== undefined) {
      const ids = sourceScope.map(row => row.id)
      if (comparePolicy) {
        const normalIds = new Set(sourceScope.filter(row => reportKey({
          ...row,
          reportState: reportState({ received_at: row.lastReportAt }, currentTime),
        }, currentTime, outages) === 'normal').map(row => row.id))
        const observations = readGroupPolicy(ids, normalIds)
        policyComparisonEvidence = []
        sourceScope = sourceScope.filter(row => {
          const evidence = observations.get(row.id)
          if (!evidence) fail(503, 'unavailable')
          const { observation, binding, sequence } = evidence
          if (policyComparison(observation, policyModule) !== policyCondition) return false
          policyComparisonEvidence.push([row.id, binding, sequence])
          return true
        })
        policyComparisonEvidence.sort(([left], [right]) => binaryCompare(left, right))
      } else if (isPolicyChangeCondition(policyCondition)) {
        const matching = readPolicyChanges(ids, allowed, policyModule, policyCondition, currentTime)
        sourceScope = sourceScope.filter(row => matching.has(row.id))
        policyChangeEvidence = [...matching].sort(([left], [right]) => binaryCompare(left, right))
      } else {
        const reported = readPolicyReports(ids, allowed, policyModule, currentTime)
        sourceScope = sourceScope.filter(row => (reported.get(row.id)?.effective ?? 'unknown') === policyCondition)
      }
    }
    let desktopChangeEvidence
    if (query.desktopChange !== undefined) {
      const matching = readDesktopChanges(sourceScope.map(row => row.id), allowed, query.desktopChange)
      sourceScope = sourceScope.filter(row => matching.has(row.id))
      desktopChangeEvidence = [...matching].sort(([left], [right]) => binaryCompare(left, right))
    }
    let preflightChangeEvidence
    if (preflightChange !== undefined) {
      const matching = readPreflightChanges(sourceScope.map(row => row.id), allowed, preflightChange)
      sourceScope = sourceScope.filter(row => matching.has(row.id))
      preflightChangeEvidence = [...matching].sort(([left], [right]) => binaryCompare(left, right))
    }
    let certificateEvidence
    if (certificateState !== undefined) {
      const matching = readMatchingCertificates(sourceScope.map(row => row.id), allowed, certificateState, asOf)
      sourceScope = sourceScope.filter(row => matching.has(row.id))
      certificateEvidence = [...matching].sort(([left], [right]) => binaryCompare(left, right))
    }
    const desktopIds = readDesktopBuildIds(sourceScope.filter(row => row.lastReportAt !== null).map(row => row.id))
    const versionSourceCounts = { desktop: 0, other: 0, unreported: 0 }
    const sourceRows = sourceScope.map(row => {
      const versionSource = row.lastReportAt === null ? 'unreported' : desktopIds.has(row.id) ? 'desktop' : 'other'
      versionSourceCounts[versionSource]++
      return { ...row, versionSource }
    })
    const versionSources = sourceRows.map(row => [row.id, row.versionSource])
      .sort(([left], [right]) => binaryCompare(left, right))
    const reportModeScope = query.versionSource === null
      ? sourceRows
      : sourceRows.filter(row => row.versionSource === query.versionSource)
    const reportModeCounts = { accepting: 0, suspended: 0 }
    const reportModes = reportModeScope.map(row => {
      const mode = reportModeOf(row)
      reportModeCounts[mode]++
      return [row.id, mode]
    }).sort(([left], [right]) => binaryCompare(left, right))
    let scoped = reportModeScope
      .filter(row => query.reportMode === null || reportModeOf(row) === query.reportMode)
      .sort((left, right) => compareRows(left, right, query))

    let featureCounts
    if (query.feature !== null) {
      featureCounts = Object.fromEntries(featureStatuses.map(status => [status, 0]))
      const reported = readFeatureStatuses(scoped.map(row => row.id), query.feature)
      scoped = scoped.filter(row => reported.has(row.id)).map(row => {
        const status = reported.get(row.id) ?? 'unknown'
        featureCounts[status]++
        return { ...row, featureReport: { id: query.feature, status } }
      })
    }
    const snapshot = createHash('sha256')
      .update(JSON.stringify([versionSourceCounts, versionSources, reportModes, scoped, collection,
        ...(attentionAssessment === null ? [] : [
          [...attentionAssessment.entries()].sort(([left], [right]) => binaryCompare(left, right)),
        ]),
        ...(policyComparisonEvidence === undefined ? [] : [policyComparisonEvidence]),
        ...(policyChangeEvidence === undefined ? [] : [policyChangeEvidence]),
        ...(desktopChangeEvidence === undefined ? [] : [desktopChangeEvidence]),
        ...(preflightChangeEvidence === undefined ? [] : [preflightChangeEvidence]),
        ...(certificateEvidence === undefined ? [] : [certificateEvidence]),
      ])).digest('hex')
    if (previous && previous.snapshot !== snapshot) fail(400, 'cursor-expired')
    const featureMatching = query.featureStatus === null
      ? scoped
      : scoped.filter(row => row.featureReport.status === query.featureStatus)
    const versionCounts = hasVersionTargets
      ? Object.fromEntries(versionStates.map(state => [state, 0]))
      : null
    if (versionCounts) {
      for (const row of featureMatching) versionCounts[row.versionTarget.state]++
    }
    const versionMatching = query.versionState === undefined
      ? featureMatching
      : featureMatching.filter(row => row.versionTarget.state === query.versionState)
    const siteDiagnostics = collectSiteDiagnostics(versionMatching, collection)
    const counts = Object.fromEntries(states.map(state => [state, 0]))
    for (const row of versionMatching) counts[row.reportState]++
    const planned = query.assignmentGap === undefined && query.policyReport === undefined && query.reportMode === null &&
      query.feature === null && query.versionState === undefined && query.versionSource === null &&
      query.desktopChange === undefined && !hasSelectionCursor && query.group === null && query.os === null &&
      query.attention !== 'only'
      ? plannedAssets.filter(asset =>
        allowed.has(asset.site) && (query.site === null || asset.site === query.site) &&
        matchesSearch(query.q, [asset.name, asset.id]),
      ).length
      : 0
    const matching = query.status === null
      ? versionMatching
      : versionMatching.filter(row => row.reportState === query.status)
    const attentionMatching = query.attention === 'only'
      ? matching.filter(row => (attentionAssessment.get(row.id)?.reasons.length ?? 0) > 0)
      : matching
    const receiptCounts = { waiting: 0, suspendedEmpty: 0, received: 0, suspendedReceived: 0 }
    for (const row of attentionMatching) {
      const suspended = reportModeOf(row) === 'suspended'
      if (row.lastReportAt === null) {
        receiptCounts[suspended ? 'suspendedEmpty' : 'waiting']++
      } else {
        receiptCounts[suspended ? 'suspendedReceived' : 'received']++
      }
    }
    const end = offset + query.limit
    const nextCursor = end < attentionMatching.length ? writeCursor(binding, asOf, end, snapshot) : null
    let items = attentionMatching.slice(offset, end)
    if (query.policyReport !== undefined || query.desktopChange !== undefined || hasSelectionCursor ||
        query.attention !== undefined) {
      items = items.map(row => ({
        ...row,
        ...(query.policyReport === undefined ? {} : { policyReport: query.policyReport }),
        ...(query.desktopChange === undefined ? {} : { desktopChange: query.desktopChange }),
        ...(preflightChange === undefined ? {} : { preflightChange }),
        ...(certificateState === undefined ? {} : { certificateState }),
        ...(query.attention === undefined ? {} : {
          attentionReasons: [...(attentionAssessment.get(row.id)?.reasons ?? [])],
        }),
      }))
    }
    return {
      asOf, scopeRevision: revision, collection, siteDiagnostics, counts, planned, reportModeCounts, featureFilters: true,
      ...(featureCounts ? { featureCounts } : {}),
      ...(versionCounts ? { versionCounts } : {}),
      versionSourceCounts,
      receiptCounts,
      ...(query.versionSource === null ? {} : { versionSource: query.versionSource }),
      ...(query.policyReport === undefined ? {} : { policyReport: query.policyReport }),
      ...(query.assignmentGap === undefined ? {} : { assignmentGap: query.assignmentGap }),
      ...(query.desktopChange === undefined ? {} : { desktopChange: query.desktopChange }),
      ...(preflightChange === undefined ? {} : { preflightChange }),
      ...(certificateState === undefined ? {} : { certificateState }),
      ...(query.attention === undefined ? {} : { attentionTotal, attentionUnknown }),
      ...(hasSelectionCursor || query.attention === 'only' ? {
        selectionCursor: writeCursor(queryBinding(revision, { ...query, limit: 100 }), asOf, 0, snapshot),
      } : {}),
      total: attentionMatching.length,
      items,
      nextCursor,
    }
  }
}
