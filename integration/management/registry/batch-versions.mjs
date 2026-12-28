import { fail, validateReport } from './validation.mjs'

const historyLimit = 20
const unavailable = () => fail(503, 'unavailable')

function validateHistory(report, saved) {
  const { sequence, receivedAt, os, version } = report
  if (typeof receivedAt !== 'string' || receivedAt.length !== 24) unavailable()
  const time = Date.parse(receivedAt)
  if (!Number.isFinite(time) || new Date(time).toISOString() !== receivedAt) unavailable()
  try {
    validateReport({ id: saved.id, generation: saved.generation, sequence, os, version })
  } catch (error) {
    if (error.code !== 'invalid-report') throw error
    unavailable()
  }
}

function project(saved, target, item, baselineSequence, history) {
  const { sequence, received_at: receivedAt, os, version } = saved
  const latest = history[0] ?? null
  const oldest = history.at(-1)
  if (!Number.isSafeInteger(sequence) || sequence < 0 || history.length > historyLimit) unavailable()
  if (receivedAt === null) {
    if (latest || os !== null || version !== null) unavailable()
  } else if (!latest || latest.sequence !== sequence || latest.receivedAt !== receivedAt ||
      latest.os !== os || latest.version !== version) unavailable()
  for (const report of history) validateHistory(report, saved)

  const { id, watchId, state, sequence: acceptedSequence, finishedAt } = item
  if (watchId === null) return { id, baselineSequence: null, baseline: null, latest }
  if (!Number.isSafeInteger(baselineSequence) || baselineSequence < 0 || baselineSequence > sequence ||
      (target.state === 'waiting' && baselineSequence !== sequence)) unavailable()

  const baseline = history.find(report => report.sequence === baselineSequence) ?? null
  if (!baseline && oldest && baselineSequence >= oldest.sequence) unavailable()
  if (state === 'received') {
    if (acceptedSequence <= baselineSequence) unavailable()
    const accepted = history.find(report => report.sequence === acceptedSequence)
    if (accepted ? accepted.receivedAt !== finishedAt :
      history.length !== historyLimit || oldest.sequence <= acceptedSequence) unavailable()
    if (history.some(report => report.sequence > baselineSequence &&
        report.sequence < acceptedSequence)) unavailable()
  }
  return { id, baselineSequence, baseline, latest }
}

export function createBatchVersions(db) {
  const readBaselines = db.prepare(`
    SELECT t.watch_id, CAST(w.baseline_sequence AS TEXT) AS sequence
    FROM report_watch_batch_target AS t
    JOIN report_watch AS w ON w.operation_id = t.watch_id AND w.binding = t.binding
    WHERE t.operation_id = ?
  `)
  const readHistory = db.prepare(`
    SELECT t.id, CAST(h.sequence AS TEXT) AS sequence, h.received_at AS receivedAt, h.os, h.version
    FROM report_watch_batch_target AS t
    JOIN report_history AS h ON h.binding = t.binding AND h.sequence IN (
      SELECT r.sequence FROM report_history AS r WHERE r.binding = t.binding
      ORDER BY r.sequence DESC LIMIT ${historyLimit + 1}
    )
    WHERE t.operation_id = ?
    ORDER BY t.ordinal, h.sequence DESC
  `)

  return (operationId, targets, savedTargets, items) => {
    const baselines = new Map(readBaselines.all(operationId).map(row => [row.watch_id, Number(row.sequence)]))
    const histories = new Map(targets.map(({ id }) => [id, []]))
    for (const { id, sequence, ...report } of readHistory.all(operationId)) {
      histories.get(id).push({ sequence: Number(sequence), ...report })
    }
    return items.map((item, ordinal) => project(savedTargets[ordinal], targets[ordinal], item,
      baselines.get(item.watchId), histories.get(item.id)))
  }
}
