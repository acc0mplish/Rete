import { isDeviceId } from '../../registry/validation.mjs'
import { nonempty, validTime } from '../session.mjs'
import { eligiblePermissions, guardWithdrawal } from './guard.mjs'
import {
  array, deny, digest, principal, principalStamp, protect, record, roleInput, signedLogin, targetKey,
} from './validation.mjs'

const eligible = Object.freeze([...eligiblePermissions])

function identityOf({ issuer, subject }) {
  return { issuer, subject }
}

function restrict(row, { events }) {
  const key = targetKey(row)
  const removed = new Set()
  for (const event of events) {
    if (event.memberId === row.id) {
      if (event.targetKey !== key) deny(409)
      removed.add(event.permission)
    } else if (event.targetKey === key || event.targetKey === targetKey(row, event.memberId)) {
      deny(409)
    }
  }
  if (!removed.size) return row
  return Object.freeze({
    ...row,
    revision: digest([row.revision, key, [...removed]]),
    permissions: Object.freeze(row.permissions.filter(permission => !removed.has(permission))),
  })
}

export function createWithdrawalScope({ organizationId, directory, clock, store }) {
  if (!isDeviceId(organizationId) || typeof clock !== 'function' ||
      typeof directory?.resolve !== 'function' || typeof directory.list !== 'function' ||
      typeof store?.read !== 'function' || typeof store.append !== 'function') deny()

  let lastClock = 0
  let busy = false
  let reentered = false

  function readOne(identity) {
    const raw = directory.resolve(identityOf(identity))
    if (raw === null) return null
    const row = principal(raw, organizationId)
    if (row.issuer !== identity.issuer || row.subject !== identity.subject) deny()
    return row
  }

  function readList() {
    const rows = array(directory.list()).map(row => principal(row, organizationId))
    const ids = new Set()
    const identities = new Set()
    for (const row of rows) {
      const key = JSON.stringify([row.issuer, row.subject])
      if (ids.has(row.id) || identities.has(key)) deny()
      ids.add(row.id)
      identities.add(key)
    }
    return rows
  }

  const narrowed = Object.freeze({
    list() {
      return protect(() => {
        const rows = readList()
        const state = store.read()
        return Object.freeze(rows.map(row => restrict(row, state)))
      })
    },
    resolve(value) {
      return protect(() => {
        const identity = record(value, ['issuer', 'subject'], 403, false)
        if (!nonempty(identity.issuer) || !nonempty(identity.subject)) deny()
        const row = readOne(identity)
        const state = store.read()
        return row && restrict(row, state)
      })
    },
  })

  function bind(authenticate) {
    if (typeof authenticate !== 'function') deny()

    function capture(req, memberId, permission) {
      const login = signedLogin(authenticate(req), organizationId)
      const now = clock()
      if (!validTime(now) || now < lastClock) deny()
      lastClock = now

      const rows = readList()
      const listedActor = rows.find(row => row.issuer === login.issuer && row.subject === login.subject)
      const listedTarget = rows.find(row => row.id === memberId)
      if (!listedActor || !listedTarget) deny()
      const rawActor = readOne(login)
      const rawTarget = readOne(listedTarget)
      if (!rawActor || !rawTarget ||
          digest(principalStamp(rawActor)) !== digest(principalStamp(listedActor)) ||
          digest(principalStamp(rawTarget)) !== digest(principalStamp(listedTarget))) deny()

      const state = store.read()
      if (now < (state.events.at(-1)?.checkedAt ?? 0)) deny()
      const actor = restrict(rawActor, state)
      const target = restrict(rawTarget, state)
      if (guardWithdrawal({ organizationId, actor, target, login, now, permission }) !== true) deny()
      const revision = digest([
        organizationId, login.sessionRevision, principalStamp(actor), principalStamp(target),
        state.generation,
      ])
      return { actor, target, revision, generation: state.generation, now }
    }

    function operate(run) {
      if (busy) {
        reentered = true
        deny()
      }
      busy = true
      reentered = false
      try {
        return protect(run)
      } finally {
        busy = false
      }
    }

    function confirm(req, memberId, permission) {
      const first = capture(req, memberId, permission)
      const current = capture(req, memberId, permission)
      if (reentered || first.revision !== current.revision) deny()
      return current
    }

    return Object.freeze({
      inspect(req, value) {
        return operate(() => {
          const { memberId } = roleInput(value, organizationId, eligible, false)
          const { actor, target, revision } = confirm(req, memberId)
          const permissions = eligible.filter(permission =>
            actor.permissions.includes(permission) && target.permissions.includes(permission))
          return Object.freeze({ organizationId, memberId, revision, permissions: Object.freeze(permissions) })
        })
      },
      withdraw(req, value) {
        return operate(() => {
          const { memberId, revision, permission } = roleInput(value, organizationId, eligible, true)
          const current = confirm(req, memberId, permission)
          if (current.revision !== revision) deny(409)
          const event = store.append(current.generation, {
            actorId: current.actor.id, memberId, targetKey: targetKey(current.target),
            permission, checkedAt: current.now,
          })
          return Object.freeze({ generation: event.sequence, memberId, permission })
        })
      },
    })
  }

  return Object.freeze({ directory: narrowed, bind })
}
