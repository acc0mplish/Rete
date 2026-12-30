import { isDeepStrictEqual } from 'node:util'
import { isDeviceId, validDesktopBuild, validReport } from '../../registry/validation.mjs'

const positiveInteger = value => Number.isSafeInteger(value) && value > 0
const certificates = new Set(['original', 'unrelated', 'replacement'])
const validTarget = target => isDeviceId(target?.targetId) && positiveInteger(target.generation)

function storedBuild(value) {
  if (typeof value !== 'string') return null
  const build = JSON.parse(value)
  // The registry writes JSON.stringify output. A round trip also rejects duplicate keys.
  return validDesktopBuild(build) && build.os === 'linux' && JSON.stringify(build) === value
    ? build : null
}

export function currentBuild(f, target) {
  try {
    if (!validTarget(target)) return null
    return f.inspect(db => {
      const rows = db.prepare(`
        SELECT i.sequence, i.os, i.version, b.desktop_build AS current_build,
          h.desktop_build AS history_build, i.received_at
        FROM assignment AS a
        JOIN installation AS i ON i.id = a.id AND i.generation = a.generation
        JOIN report_desktop_build AS b ON b.binding = a.binding AND b.sequence = i.sequence
        JOIN report_history AS h ON h.binding = a.binding AND h.sequence = i.sequence
        WHERE a.id = ? AND a.generation = ? AND i.active = 1 AND i.received_at IS NOT NULL
          AND h.os = i.os AND h.version = i.version AND h.received_at = i.received_at
          AND h.preflight_origin = 'reported' AND h.feature_modules IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM report_history AS newer
            WHERE newer.binding = a.binding AND newer.sequence > i.sequence
          )
          AND NOT EXISTS (
            SELECT 1 FROM report_features AS features
            WHERE features.binding = a.binding AND features.sequence = i.sequence
          )
          AND NOT EXISTS (
            SELECT 1 FROM report_frontend_build AS frontend
            WHERE frontend.binding = a.binding AND frontend.sequence = i.sequence
          )
      `).all(target.targetId, target.generation)
      if (rows.length !== 1) return null
      const { sequence, os, version, current_build, history_build, received_at } = rows[0]
      const desktopBuild = storedBuild(current_build)
      const historyBuild = storedBuild(history_build)
      const receiptTime = Date.parse(received_at)
      if (!positiveInteger(sequence) || !desktopBuild || desktopBuild.os !== os ||
          desktopBuild.version !== version || !isDeepStrictEqual(desktopBuild, historyBuild) ||
          !Number.isFinite(receiptTime) || new Date(receiptTime).toISOString() !== received_at) return null
      return { sequence, desktopBuild }
    })
  } catch {
    return null
  }
}

export async function submitBuild(f, certificate, target, sequence) {
  try {
    if (!certificates.has(certificate) || !validTarget(target) || !positiveInteger(sequence)) return false
    const { targetId: id, generation, root } = target
    const fresh = await root.desktopBuild()
    if (!validDesktopBuild(fresh) || fresh.os !== 'linux') return false
    const desktopBuild = { ...fresh }
    const body = { id, generation, sequence, os: desktopBuild.os, version: desktopBuild.version, desktopBuild }
    if (!validReport(body)) return false
    const { response } = await f.exchange('reports', { certificate, body })
    return isDeepStrictEqual(response, [200, { accepted: true }]) &&
      isDeepStrictEqual(currentBuild(f, { targetId: id, generation }), { sequence, desktopBuild })
  } catch {
    return false
  }
}
