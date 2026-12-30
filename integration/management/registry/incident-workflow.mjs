import { closeSync, openSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createMonitorState } from './incident-monitor-state.mjs'
import { createOutbox } from './incident-outbox.mjs'
import { covers, currentGrant, recovered, recoveryFor, safeId } from './incident-proof.mjs'
import { createRecoveryProof } from './incident-recovery-proof.mjs'

const sources = new Set(['api', 'database', 'worker', 'collector', 'relay', 'device'])
const messages = new Set([
  'incident-invalid', 'incident-forbidden', 'incident-conflict', 'incident-unrecovered',
  'incident-unavailable',
])
const unavailable = () => new Error('incident-unavailable')
const invalid = () => new Error('incident-invalid')
const forbidden = () => new Error('incident-forbidden')
const sanitized = error => messages.has(error?.message) ? new Error(error.message) : unavailable()
const guard = fn => (...args) => {
  try {
    return fn(...args)
  } catch (error) {
    throw sanitized(error)
  }
}

export const createIncidentWorkflow = guard(function createIncidentWorkflow({
  path, clock, resolve, deliver, readRecovery, monitor,
}) {
  if (typeof path !== 'string' || !path || path === ':memory:' ||
      ![clock, resolve, deliver, readRecovery].every(fn => typeof fn === 'function')) throw invalid()
  try {
    closeSync(openSync(path, 'wx', 0o600))
  } catch (error) {
    if (error.code !== 'EEXIST') throw unavailable()
  }
  const db = new DatabaseSync(path)
  try {
    return workflow(db, { clock, resolve, deliver, readRecovery, monitor })
  } catch (error) {
    db.close()
    throw error
  }
})

function workflow(db, { clock, resolve, deliver, readRecovery, monitor }) {
  db.exec('PRAGMA busy_timeout = 1000')
  const outbox = createOutbox(db)
  const recovery = createRecoveryProof(db)
  const find = db.prepare('SELECT * FROM workflow_incidents WHERE organization = ? AND id = ?')
  const candidates = db.prepare(`
    SELECT * FROM workflow_incidents WHERE organization = ? ORDER BY openedAt, id
  `)
  const insert = db.prepare(`
    INSERT INTO workflow_incidents (organization, id, site, source, deviceId, openedAt)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (organization, id) DO NOTHING
  `)
  const monitored = createMonitorState(db, insert, find)
  const monitorScope = monitor && Object.freeze({ ...monitor.scope })
  const acknowledge = db.prepare(`
    UPDATE workflow_incidents SET state = 'acknowledged'
    WHERE organization = ? AND id = ? AND state = 'open'
  `)
  const assign = db.prepare(`
    UPDATE workflow_incidents SET assignee = ?
    WHERE organization = ? AND id = ? AND state != 'resolved'
  `)
  let lastObservation
  let closed = false
  const inFlight = new Set()

  function now() {
    const at = clock()
    if (!Number.isSafeInteger(at) || at < 0) throw invalid()
    return at
  }
  function grant(ref) {
    if (closed) throw unavailable()
    return currentGrant(resolve, ref)
  }
  function scoped(ref, id, access = grant(ref)) {
    if (!safeId(id)) throw invalid()
    const incident = find.get(access.organization, id)
    if (!incident || !covers(access, incident)) throw forbidden()
    return incident
  }
  function revalidate(ref, initial, incident) {
    const access = grant(ref)
    if (access.actor !== initial.actor || access.login !== initial.login ||
        !covers(access, incident)) throw forbidden()
    const current = scoped(ref, incident.id, access)
    if (current.site !== incident.site || current.organization !== incident.organization ||
        current.id !== incident.id || current.source !== incident.source ||
        current.deviceId !== incident.deviceId || current.openedAt !== incident.openedAt) throw forbidden()
    return current
  }
  const read = (ref, id) => view(scoped(ref, id))
  function view({ organization, id, source, state, assignee, openedAt }) {
    outbox.expire(organization, id, now())
    return { id, source, state, assignee, openedAt, attempts: outbox.history(organization, id) }
  }
  function currentObservation(incident, evidence) {
    return lastObservation && evidence.at === lastObservation.at &&
      evidence.generation === lastObservation.generation &&
      evidence.continuity === lastObservation.continuity && monitor.isCurrent(lastObservation) &&
      monitorScope.organization === incident.organization && monitorScope.site === incident.site
  }
  async function sample(ref) {
    try {
      if (!monitor) throw unavailable()
      const initial = grant(ref)
      if (!covers(initial, monitorScope)) throw forbidden()
      const observation = await monitor.observe(now())
      const at = now()
      const access = grant(ref)
      if (access.actor !== initial.actor || access.login !== initial.login ||
          !covers(access, monitorScope)) throw forbidden()
      if (!monitor.isCurrent(observation)) throw unavailable()
      const result = monitored.record(monitorScope, observation, at)
      if (result) lastObservation = observation
      return result
    } catch (error) {
      throw sanitized(error)
    }
  }
  async function tick(ref) {
    try {
      const initial = grant(ref)
      for (const incident of candidates.all(initial.organization)) {
        if (closed) return
        if (!covers(initial, incident)) continue
        while (!closed) {
          const access = grant(ref)
          if (access.actor !== initial.actor || access.login !== initial.login ||
              access.organization !== initial.organization) return
          if (!covers(access, incident)) break
          const at = now()
          const current = find.get(incident.organization, incident.id)
          const evidence = monitored.evidence(current, at)
          let dispatch = current.state === 'open' &&
            (!evidence || (evidence.dispatch && currentObservation(current, evidence)))
          if (dispatch && incident.source === 'device') {
            let proof = null
            try {
              proof = recoveryFor(readRecovery, incident, at)
            } catch {
              // Missing observation suppresses device delivery until collection can be verified.
            }
            dispatch = proof?.collection === 'available' && !recovered(incident, proof, at)
          }
          const latest = grant(ref)
          if (latest.actor !== initial.actor || latest.login !== initial.login ||
              latest.organization !== initial.organization) return
          if (!covers(latest, incident)) break
          if (evidence && !currentObservation(current, evidence)) break
          const event = outbox.claim(incident, at, dispatch)
          if (!event) break
          const attempt = { incident, event }
          inFlight.add(attempt)
          let outcome = 'failed'
          try {
            outcome = await deliver({ ...event }) === true ? 'delivered' : 'failed'
          } catch {
            // The synthetic adapter reports failure through rejection or a non-true result.
          }
          if (!closed) outbox.complete(incident, event, outcome)
          inFlight.delete(attempt)
        }
      }
    } catch (error) {
      throw sanitized(error)
    }
  }

  return {
    open: guard((ref, { id, organization, site, source, deviceId }) => {
      const access = grant(ref)
      if (!safeId(id) || !sources.has(source) ||
          (source === 'device' ? !safeId(deviceId) : deviceId !== null)) throw invalid()
      if (!covers(access, { organization, site })) throw forbidden()
      if (!insert.run(organization, id, site, source, deviceId, now()).changes) {
        throw new Error('incident-conflict')
      }
      return read(ref, id)
    }),
    acknowledge: guard((ref, id) => {
      const { organization, state } = scoped(ref, id)
      if (state === 'resolved') throw new Error('incident-conflict')
      acknowledge.run(organization, id)
      return read(ref, id)
    }),
    assign: guard((ref, id, assigneeRef) => {
      const initial = grant(ref)
      const incident = scoped(ref, id, initial)
      const assignee = grant(assigneeRef)
      if (!covers(assignee, incident)) throw forbidden()
      revalidate(ref, initial, incident)
      if (!assign.run(assignee.actor, incident.organization, id).changes) {
        throw new Error('incident-conflict')
      }
      return view(revalidate(ref, initial, incident))
    }),
    resolveIncident: guard((ref, id) => {
      const initial = grant(ref)
      const incident = scoped(ref, id, initial)
      if (incident.state !== 'resolved') {
        const at = now()
        const evidence = monitored.evidence(incident, at)
        const proof = evidence ? null : recoveryFor(readRecovery, incident, at)
        const snapshot = proof && (incident.source === 'device'
          ? { ...proof, latest: { ...proof.latest }, cause: { ...proof.cause } }
          : { recovered: proof.recovered })
        const healthy = evidence
          ? evidence.recovered && currentObservation(incident, evidence)
          : recovered(incident, snapshot, at)
        if (at < incident.openedAt || !healthy) throw new Error('incident-unrecovered')
        recovery.finish(incident, Boolean(evidence), () => {
          revalidate(ref, initial, incident)
          const checkedAt = now()
          const latest = monitored.evidence(incident, checkedAt)
          const stillHealthy = evidence
            ? latest?.recovered && latest.at === evidence.at && latest.generation === evidence.generation &&
              latest.continuity === evidence.continuity && currentObservation(incident, latest)
            : !latest && recovered(incident, snapshot, checkedAt)
          if (!stillHealthy) throw new Error('incident-unrecovered')
          return checkedAt
        })
      }
      return view(revalidate(ref, initial, incident))
    }),
    read: guard((ref, id) => {
      const incident = scoped(ref, id)
      const outcome = recovery.read(incident)
      return outcome ? { ...view(incident), recovery: outcome } : view(incident)
    }),
    sample,
    tick,
    close: guard(() => {
      if (closed) return
      for (const { incident, event } of inFlight) outbox.complete(incident, event, 'unknown')
      db.close()
      closed = true
    }),
  }
}
