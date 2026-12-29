import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { guestActionDriver } from './guest_action_driver.mjs'
import { createGuestView } from '../../registry/guest-view.mjs'
import { ROOM_GUEST_FIXTURE_SOURCE as origin } from '../../registry/room-guest.mjs'
import { ROOM_INVITATION_TTL_MS } from '../../registry/room-invitations.mjs'

const client = new URL('../../../../client/', import.meta.url)
const require = createRequire(new URL('package.json', client))
const { build } = await import(require.resolve('vite'))
const gates = Object.freeze({
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
})

async function bundle(enabled, entry) {
  const result = await build({
    root: fileURLToPath(client),
    configFile: false,
    envFile: false,
    publicDir: false,
    logLevel: 'silent',
    cacheDir: process.cwd(),
    css: { postcss: { plugins: [] } },
    oxc: { jsx: { runtime: 'automatic' } },
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
      'import.meta.env.VITE_RETE_GUEST_VIEW': JSON.stringify(enabled ? '1' : '0'),
    },
    build: {
      write: false,
      lib: { entry: fileURLToPath(new URL(entry, client)), formats: ['es'], fileName: 'guest' },
    },
  })
  assert.ok(!Array.isArray(result) || result.length === 1, 'expected one ES output')
  const files = (Array.isArray(result) ? result[0] : result).output
  assert.equal(files.filter(file => file.type === 'chunk' && file.isEntry).length, 1)
  return files
}

const off = await bundle(false, 'src/modules/guest-view-entry.ts')
assert.equal(off.length, 1, 'disabled loader emitted extra assets')
assert.ok(off[0].isEntry && off[0].imports.length === 0 && off[0].dynamicImports.length === 0)
assert.ok(Object.keys(off[0].modules).every(id => !id.includes('/components/GuestView')))
const disabled = await import('data:text/javascript;base64,' + Buffer.from(off[0].code).toString('base64'))
assert.equal(disabled.loadGuestView, null)

const files = await bundle(true, 'tests/browser/guest-view.js')
assert.ok(files.some(file => file.type === 'chunk' &&
  Object.keys(file.modules).some(id => /\/components\/GuestView(?:\.|\/)/.test(id))),
'enabled fixture did not bundle GuestView')
const entry = '/' + files.find(file => file.isEntry).fileName
const assets = new Map()
const styles = []
for (const file of files) {
  const path = '/' + file.fileName
  if (file.type === 'chunk') {
    assets.set(path, { type: 'text/javascript', body: file.code })
  } else {
    assert.ok(path.endsWith('.css'), 'unexpected fixture asset type')
    styles.push(path)
    assets.set(path, { type: 'text/css', body: String(file.source) })
  }
}
assert.ok(styles.length > 0, 'enabled fixture emitted no styles')

let room, observe, observerTab, invitedTab
let time = 0
const tabs = new Map()
const actionDriver = guestActionDriver(() => room, tabs, () => time, () => { time += 100 })
function reset() {
  room?.close()
  observe = observerTab = invitedTab = undefined
  time = 1_000
  room = createGuestView({ source: origin, gates, now: () => time, hostApprovalKey: actionDriver.hostApprovalKey })
  for (const method of ['issue', 'revoke', 'updateGates', 'observe', 'request', 'close']) {
    assert.equal(typeof room?.[method], 'function', 'missing guest view method ' + method)
  }
  assert.ok(room.operator && room.guest && room.operator !== room.guest)
}

function command({ op, path, role, tab, action, expected, sequence, challenge, kind }) {
  switch (op) {
    case 'asset': {
      const asset = assets.get(path)
      assert.ok(asset)
      return asset
    }
    case 'reset': reset(); return true
    case 'issue':
      assert.ok(Number.isSafeInteger(tab) && tab > 0)
      if (!room.issue(room.operator)) return false
      invitedTab = tab
      return room.revision
    case 'revoke': return room.revoke(room.operator)
    case 'expire': time += ROOM_INVITATION_TTL_MS; return true
    case 'block': room.updateGates({ ...gates, entitled: false }); return true
    case 'disconnect':
      return role === 'guest' && observerTab === tab && expected === room.revision &&
        room.disconnect(room.guest, tabs.get(tab), expected)
    case 'current':
      return role === 'guest' && observerTab === tab && expected === room.revision &&
        observe?.(sequence) === true ? challenge : false
    case 'guest-action':
    case 'action-approve':
    case 'action-expire':
    case 'action-revoke':
      return actionDriver.handle({ op, role, tab, kind, expected, sequence })
    case 'request': {
      assert.ok(['guest', 'operator'].includes(role))
      assert.ok(Number.isSafeInteger(tab) && tab > 0)
      if (!tabs.has(tab)) tabs.set(tab, Object.freeze({}))
      if (action === 'join' && tab !== invitedTab) return { dto: { status: 'denied' }, revision: null }
      const dto = room.request(room[role], tabs.get(tab), action, expected)
      if (dto.status === 'joined') {
        observe = room.observe(room[role], tabs.get(tab), expected)
        observerTab = tab
      }
      return { dto, revision: ['joined', 'frame', 'left'].includes(dto.status) ? expected : null }
    }
    default: throw new Error('unknown driver operation')
  }
}

reset()
assert.equal(room.issue(room.guest), false)
assert.equal(room.revoke(room.guest), false)
assert.equal(room.issue(room.operator), true)
assert.deepEqual(await room.request({ ...room.guest }, {}, 'join', room.revision), { status: 'denied' })
reset()

console.log(JSON.stringify({ ready: true, origin, entry, styles, assets: [...assets.keys()] }))
try {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const value = await command(JSON.parse(line))
    assert.notEqual(value, undefined, 'driver returned no result')
    console.log(JSON.stringify({ value }))
  }
} finally {
  room.close()
}
