import { fail, isDeviceId, isSiteId } from '../../registry/validation.mjs'
import { nonempty, validTime } from '../session.mjs'
import { exactDataFields, projectReport } from './report.mjs'

export const deviceErrors = Object.freeze({
  400: 'invalid-device-command',
  401: 'organization-login-required',
  403: 'device-forbidden',
  404: 'device-not-found',
  409: 'device-scope-stale',
})
const errors = deviceErrors

function exactKeys(value, ...keys) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

export function validateDeviceCommand(command) {
  if (exactKeys(command, 'action', 'query') && command.action === 'list' &&
      typeof command.query === 'string' && command.query.length <= 200) {
    return { action: 'list', query: command.query }
  }
  if (exactKeys(command, 'action', 'id') && command.action === 'detail' && isDeviceId(command.id)) {
    return { action: 'detail', id: command.id }
  }
  if (exactKeys(command, 'action') && command.action === 'export') return { action: 'export' }
  fail(400, errors[400])
}

async function binding(orgConsole, session, action) {
  const review = await orgConsole.review(session)
  const { organizationId, principalId, scopeRevision, checkedAt, directorySyncedAt } = review
  const actor = review.rows.find(row => row.id === principalId)
  if (actor?.role !== 'admin' || !actor.permissions.includes('device.read')) fail(403, errors[403])
  const canExport = actor.permissions.includes('export')
  if (action === 'export' && !canExport) fail(403, errors[403])
  if (!validTime(checkedAt) || !validTime(directorySyncedAt) ||
      directorySyncedAt > checkedAt || checkedAt - directorySyncedAt > 300_000) {
    fail(409, errors[409])
  }
  return { organizationId, principalId, scopeRevision, checkedAt, directorySyncedAt, canExport }
}

async function readRows(orgConsole, session, command, includeReport) {
  if (includeReport) {
    if (command.action === 'list') return orgConsole.reportedList(session, command.query)
    return [await orgConsole.reportedDetail(session, command.id)]
  }
  if (command.action === 'list') return orgConsole.list(session, command.query)
  if (command.action === 'detail') return [await orgConsole.detail(session, command.id)]
  return orgConsole.exportRows(session)
}

function projectRows(rows, command, includeReport) {
  if (!Array.isArray(rows) || rows.length > 200) fail(409, errors[409])
  const ids = new Set()
  return Array.from(rows, row => {
    if (includeReport && !exactDataFields(row, 'id', 'name', 'siteId', 'groupId', 'report')) {
      fail(409, errors[409])
    }
    const { id, name, siteId, groupId } = row ?? {}
    if (!isDeviceId(id) || !nonempty(name) || !isSiteId(siteId) ||
        !isDeviceId(groupId) || ids.has(id)) fail(409, errors[409])
    if (includeReport && command.action === 'detail' && id !== command.id) fail(409, errors[409])
    ids.add(id)
    const projected = { id, name, siteId, groupId }
    if (includeReport) projected.report = projectReport(row.report, Infinity)
    return projected
  })
}

export function createScopedDeviceEndpoint({ orgConsole, includeReport = false }) {
  return async function scopedDeviceEndpoint(req, input) {
    try {
      const command = validateDeviceCommand(input)
      if (req?.socket?.encrypted !== true) fail(401, errors[401])
      const session = await orgConsole.open(req)
      let completed = false
      try {
        const initial = await binding(orgConsole, session, command.action)
        const reported = includeReport === true && command.action !== 'export'
        const rows = projectRows(await readRows(orgConsole, session, command, reported), command, reported)
        const current = await binding(orgConsole, session, command.action)
        if (current.organizationId !== initial.organizationId || current.principalId !== initial.principalId ||
            current.scopeRevision !== initial.scopeRevision) fail(409, errors[409])
        if (reported) {
          if (current.checkedAt < initial.checkedAt ||
              rows.some(({ report }) => report.lastReportAt !== null &&
                Date.parse(report.lastReportAt) > current.checkedAt)) fail(409, errors[409])
          // The final review can yield while a report changes independently of directory scope.
          const latest = projectRows(await readRows(orgConsole, session, command, true), command, true)
          if (JSON.stringify(latest) !== JSON.stringify(rows)) fail(409, errors[409])
        }
        completed = true
        return { status: 200, body: { ...current, rows } }
      } finally {
        try {
          await orgConsole.close(session)
        } catch (error) {
          if (completed) throw error
        }
      }
    } catch (error) {
      const status = Number.isInteger(error?.status) && Object.hasOwn(errors, error.status)
        ? error.status
        : 409
      return { status, body: { error: errors[status] } }
    }
  }
}
