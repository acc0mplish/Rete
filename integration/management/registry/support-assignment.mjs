import { createAssignmentTimeline } from './support-assignment-timeline.mjs'
import { createSupportQueue } from './support-queue.mjs'
import { createSyntheticSupport } from './support-session.mjs'
import { supportRevision } from './support-lifecycle.mjs'
import { requireSupportWrite, supportTransaction } from './support-receipts.mjs'
import {
  createSupportAuthorization, digest, forbidden, guardedEvidenceDatabase, identity, stale,
} from './support-authorization.mjs'

export function createSupportAssignment({
  db, registry, organizationId, synthetic, verifyContext, resolveTarget, now, monotonicNow, readQuality,
}) {
  if (synthetic !== true || typeof verifyContext !== 'function' || typeof resolveTarget !== 'function') forbidden()
  let command, review
  const queueDb = {
    get isTransaction() { return db.isTransaction },
    prepare: sql => db.prepare(sql),
    exec(sql) {
      // Reviewed calls share an outer transaction with timeline projection.
      if (!review || !['BEGIN', 'BEGIN IMMEDIATE', 'COMMIT', 'ROLLBACK'].includes(sql)) db.exec(sql)
    },
  }
  const queue = createSupportQueue({
    db: queueDb, registry, organizationId, synthetic,
    verifyContext(principal) {
      const context = verifyContext(principal)
      if (review) review.context = context
      if (command) checkCommand(context)
      return context
    },
  })
  const auth = createSupportAuthorization({ db, registry, organizationId, verifyContext, resolveTarget })
  supportTransaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS support_assignment_claim (
      id TEXT PRIMARY KEY, binding TEXT NOT NULL, device_id TEXT NOT NULL,
      revision INTEGER NOT NULL, pin TEXT NOT NULL, stopped INTEGER NOT NULL DEFAULT 0,
      UNIQUE (binding, revision)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS support_assignment_pending
      ON support_assignment_claim(device_id, stopped);
  `))
  const timeline = createAssignmentTimeline(db)
  const pending = db.prepare('SELECT id FROM support_assignment_claim WHERE device_id = ? AND stopped = 0')
  const byId = db.prepare('SELECT * FROM support_assignment_claim WHERE id = ?')
  const byClaim = db.prepare('SELECT * FROM support_assignment_claim WHERE binding = ? AND revision = ?')
  const add = db.prepare('INSERT INTO support_assignment_claim (id, binding, device_id, revision, pin) VALUES (?, ?, ?, ?, ?)')
  const released = db.prepare('UPDATE support_assignment_claim SET stopped = 1 WHERE id = ? AND stopped = 0')
  function checkStopCommand(pin, input) {
    const row = auth.row.get(pin.binding)
    if (!row || supportRevision(row) !== input.revision || !row.revoked || row.host_stop ||
        row.site !== input.site || row.device_id !== input.deviceId || row.generation !== input.generation ||
        auth.claim.get(pin.binding)?.revision !== pin.claim) stale()
  }

  function checkCommand(context) {
    const { input, stop, pin } = command
    if (input.action === 'claim' && context?.role === 'operator') {
      const installation = auth.active.get(input.site, input.deviceId, input.generation)
      const row = installation && auth.row.get(installation.binding)
      if (!row || supportRevision(row) !== input.revision) stale()
      const operator = identity(context.actor)
      const target = auth.target(row)
      const ownerHash = digest(context.actor.issuer, context.actor.subject)
      const revision = row.revision + 1
      const id = digest(organizationId, row.binding, revision)
      const value = {
        id, binding: row.binding, site: row.site, deviceId: row.device_id, generation: row.generation,
        claim: revision, operator, operatorId: context.actor.id,
        ownerHash, host: target.host, user: target.user, target,
      }
      const encoded = JSON.stringify(value)
      if (command.created) {
        if (command.created !== id || byId.get(id)?.pin !== encoded) stale()
      } else {
        if (pending.get(row.device_id)) stale()
        requireSupportWrite(add.run(id, row.binding, row.device_id, revision, encoded))
        command.created = id
      }
    }
    if (input.action === 'controller-ack' || input.action === 'host-ack') {
      const role = input.action === 'host-ack' ? 'host' : 'operator'
      const installation = auth.active.get(input.site, input.deviceId, input.generation)
      const latest = installation && auth.claim.get(installation.binding)
      const entry = latest && byClaim.get(installation.binding, latest.revision)
      if (context?.role !== role || !entry || entry.stopped ||
          JSON.parse(entry.pin)[role] !== identity(context.actor)) forbidden()
    }
    if (input.action === 'host-stop') {
      if (!pin || !stop || context?.role !== 'host' || context.binding !== pin.binding ||
          identity(context.actor) !== pin.host) forbidden()
      checkStopCommand(pin, input)
      const evidence = db.prepare('SELECT state FROM support_session WHERE generation = 1 AND id = ?').get(pin.id)
      const state = evidence && JSON.parse(evidence.state)
      if (state?.stop?.state !== 'terminated' || state.stop.id !== stop.stopId ||
          state.stop.receipt !== stop.receipt || state.input !== false || state.transfer !== false) stale()
      if (!command.marked) {
        requireSupportWrite(released.run(pin.id))
        command.marked = true
      }
    }
  }

  function mutate(principal, input, pin, stop, reviewed = false) {
    if (command || (review && !reviewed)) stale()
    // Queue validates the same command snapshot it authorizes.
    if (!input || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) stale()
    const snapshot = Object.create(null, Object.getOwnPropertyDescriptors(input))
    for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(snapshot))) {
      if (!Object.hasOwn(descriptor, 'value')) stale()
    }
    command = { input: snapshot, pin, stop }
    try {
      if (reviewed) return queue.mutateReviewed(principal, snapshot)
      const result = queue.mutate(principal, snapshot)
      return command.created ? { ...result, assignmentId: command.created } : result
    } finally {
      command = undefined
    }
  }
  function reviewed(operation, begin) {
    if (review || command) stale()
    return supportTransaction(db, () => {
      review = {}
      try {
        const result = operation()
        const { role, actor } = review.context
        return timeline.project(result, role === 'operator' ? identity(actor) : null)
      } finally {
        review = undefined
      }
    }, begin)
  }

  function evidence(principal, id, role, stopping = false, stopCommand) {
    if (review || command || typeof id !== 'string') stale()
    const entry = byId.get(id)
    if (!entry || entry.stopped) stale()
    const pin = JSON.parse(entry.pin)
    const { target } = pin
    const generation = 1
    const actor = (kind, id) => ({ organizationId, generation, kind, id, siteIds: new Set([pin.site]) })
    const guarded = guardedEvidenceDatabase(db, () => {
      const current = byId.get(id)
      if (!current || current.stopped || current.pin !== entry.pin) stale()
      auth.live(pin, principal, role, stopping)
      if (stopCommand) checkStopCommand(pin, stopCommand)
    })
    const support = createSyntheticSupport({
      db: guarded, organizationId, generation, now, monotonicNow, readQuality,
      sessions: [{
        id, siteId: pin.site, operatorId: pin.operatorId, hostId: target.hostId,
        userId: target.userId, transport: target.transport,
        grant: { id, expiresAt: target.expiresAt, operations: target.operations },
      }],
    })
    return { pin, support, guarded, operator: actor('operator', pin.operatorId), host: actor('host', target.hostId) }
  }

  function consent(principal, id, role, operation) {
    const { support, pin, guarded, operator, host } = evidence(principal, id, role)
    return guarded.withTimeline(() => timeline.capture(pin), () => operation(support, role === 'user' ? host : operator))
  }

  return Object.freeze({
    list(principal, site) {
      if (review || command) stale()
      return queue.list(principal, site)
    },
    mutate: (principal, input) => mutate(principal, input),
    listReviewed: (principal, site) => reviewed(() => queue.listReviewed(principal, site), 'BEGIN'),
    mutateReviewed: (principal, input) => reviewed(() => mutate(principal, input, undefined, undefined, true)),
    async readSessionQuality(principal, id) {
      const { support, operator } = evidence(principal, id, 'operator')
      return support.readSessionQuality(operator, id)
    },
    requestConsent(principal, id, action) {
      return consent(principal, id, 'operator', (support, actor) => support.requestConsent(actor, id, action))
    },
    decideConsent(principal, id, requestId, action, decision) {
      return consent(principal, id, 'user', (support, actor) => support.decideConsent(actor, id, requestId, action, decision))
    },
    consumeConsent(principal, id, requestId, action) {
      return consent(principal, id, 'operator', (support, actor) => support.consumeConsent(actor, id, requestId, action))
    },
    receiveStop(principal, id) {
      const { support, operator, host } = evidence(principal, id, 'host', true)
      const { id: stopId } = support.requestStop(operator, id)
      return support.receiveStop(host, id, stopId)
    },
    confirmStop(principal, id, input, reply) {
      if (input?.action !== 'host-stop' || typeof reply?.stopId !== 'string' ||
          typeof reply.receipt !== 'string') stale()
      const stop = { stopId: reply.stopId, receipt: reply.receipt }
      const command = { ...input }
      const { support, operator, pin } = evidence(principal, id, 'host', true, command)
      support.confirmStop(operator, id, stop)
      return mutate(principal, command, pin, stop)
    },
  })
}
