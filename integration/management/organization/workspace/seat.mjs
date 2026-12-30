import { types } from 'node:util'
import { cookiePair, incoming, request } from '../oidc-fixture.mjs'
import { requireFresh, validTime } from '../session.mjs'

const organizationId = 'synthetic-org'
const sessionRevision = /^[0-9a-f]{32}$/
const rosterPermissions = ['member.read', 'member.assign', 'member.edit']
const seats = {
  admin: {
    duty: 'admin', id: 'admin', subject: 'admin-subject', label: '합성 관리자',
    permissions: [...rosterPermissions, 'device.read', 'export', 'role.manage', 'report.manage'],
  },
  roster: {
    duty: 'roster', id: 'roster-admin', subject: 'roster-admin-subject', label: '합성 부서 관리자',
    permissions: rosterPermissions,
  },
  devices: {
    duty: 'devices', id: 'device-reader', subject: 'device-reader-subject', label: '합성 기기 담당자',
    permissions: ['device.read'],
  },
}

export function selectWorkspaceSeat(settings = {}) {
  if (!settings || typeof settings !== 'object' || types.isProxy(settings) ||
      Object.getPrototypeOf(settings) !== Object.prototype ||
      Reflect.ownKeys(settings).some(key => key !== 'duty')) {
    throw new TypeError('Invalid synthetic workspace settings')
  }
  const descriptor = Object.getOwnPropertyDescriptor(settings, 'duty')
  const duty = (descriptor && !Object.hasOwn(descriptor, 'value')) ? null : descriptor?.value
  const selected = duty === undefined ? 'admin' : duty
  if (typeof selected !== 'string' || !Object.hasOwn(seats, selected)) {
    throw new TypeError('Invalid synthetic workspace duty')
  }
  const seat = seats[selected]
  return Object.freeze({ ...seat, permissions: Object.freeze([...seat.permissions]) })
}

export function workspaceAccounts(orgId, members, seat) {
  const [selected, viewer] = members
  return members.map(member => ({
    ...member, organizationId: orgId, enabled: true, source: 'oidc',
    label: member === viewer ? '현장 지원 담당자' : member.label,
    permissions: member === selected ? [...seat.permissions] : ['member.read', 'device.read', 'export'],
    groups: member.id === 'hidden' ? ['group-2'] : ['group-1'],
  }))
}

export function bindWorkspaceSeat({ seat, viewer, config, orgConsole, clock, handle, login }) {
  async function issueCookie(subject) {
    try {
      const result = await login(handle, subject, ['pwd', 'mfa'])
      if (result.status !== 302 || result.headers.location !== '/' || !result.tokenIssued) {
        throw new Error('Invalid synthetic login response')
      }
      return cookiePair(result.headers['set-cookie'], '__Host-rete-session')
    } catch {
      throw new Error('Synthetic workspace login failed')
    }
  }

  async function workspaceDuty(cookie) {
    if (typeof cookie !== 'string') return null
    try {
      const session = await orgConsole.open(incoming('GET', '/', { cookie }))
      let current
      try {
        current = await orgConsole.self(session)
      } finally {
        try {
          await orgConsole.close(session)
        } catch (error) {
          if (current) throw error
        }
      }
      const { principalId, scopeRevision, directorySyncedAt, role, permissions } = current
      if (current.organizationId !== organizationId || principalId !== seat.id || role !== 'admin' ||
          typeof scopeRevision !== 'string' || !sessionRevision.test(scopeRevision) ||
          !validTime(directorySyncedAt) ||
          permissions.length !== seat.permissions.length ||
          !seat.permissions.every(permission => permissions.includes(permission))) return null
      requireFresh({ syncedAt: directorySyncedAt }, clock())
      return Object.freeze({ organizationId, principalId, scopeRevision, duty: seat.duty, directorySyncedAt })
    } catch (error) {
      if ([401, 403, 409].includes(error?.status)) return null
      throw error
    }
  }

  async function workspaceCurrent(cookie) {
    try {
      const duty = await workspaceDuty(cookie)
      return duty && { scopeRevision: duty.scopeRevision }
    } catch {
      return null
    }
  }

  return {
    async workspaceLogin() {
      const cookie = await issueCookie(seat.subject)
      const current = await workspaceCurrent(cookie)
      if (!current) throw new Error('Synthetic workspace login failed')
      return { cookie, scopeRevision: current.scopeRevision }
    },
    workspaceCurrent,
    workspaceDuty,
    async workspaceLogout(cookie, scopeRevision) {
      if (typeof scopeRevision !== 'string' || !sessionRevision.test(scopeRevision)) return false
      const current = await workspaceCurrent(cookie)
      if (current?.scopeRevision !== scopeRevision) return false
      const response = await request(handle, incoming('POST', '/auth/logout', {
        cookie, origin: config.origin, 'x-rete-session-revision': scopeRevision,
      }))
      return response.status === 204
    },
    cookie: () => issueCookie(seat.subject),
    viewerCookie: () => issueCookie(viewer.subject),
  }
}
