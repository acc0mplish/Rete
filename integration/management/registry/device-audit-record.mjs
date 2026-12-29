import { createHash } from 'node:crypto'
import { fail } from './validation.mjs'

const fields = [
  'timestamp', 'event', 'module', 'reason', 'peer', 'session', 'summary', 'previous', 'hash',
]
const zeroId = '0'.repeat(32)

// Wire IDs from crates/rete-module/src/registry/generated.rs (ModuleId::as_str).
const modules = new Set([
  'core.proto', 'core.link', 'core.host', 'core.controller', 'core.identity',
  'core.input', 'core.capture-encode', 'core.ui-shell', 'usb.dock', 'codec.riv',
  'media.opus', 'display.topology', 'clipboard.backend', 'session.diagnostics',
  'media.metal-decode', 'media.audio', 'media.mic', 'media.camera', 'input.gamepad',
  'display.virtual', 'display.privacy', 'display.extension', 'app.remote',
  'session.annotation', 'clipboard.text-image', 'clipboard.files', 'terminal',
  'session.view-only', 'session.device-action', 'session.host-mute', 'session.direct',
  'console.web', 'console.tv', 'devices.address-book', 'system.update', 'system.tray',
  'system.autostart', 'system.wallpaper', 'system.popout', 'system.awdl', 'system.power',
  'host.winsvc', 'system.maintenance', 'platform.capture-backends', 'server.relay',
  'server.codes', 'server.limits', 'server.web-console', 'account.fleet', 'policy.org',
  'audit.collect', 'files.manager', 'automation.cli', 'automation.mcp', 'net.port-forward',
  'session.recording', 'ops.wall', 'ops.power', 'relay.managed', 'agent.headless', 'ui.branding',
])

function hasDataField(object, key) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key)
  return descriptor?.enumerable && Object.hasOwn(descriptor, 'value')
}

function isUint(value) {
  return Number.isSafeInteger(value) && value >= 0
}

function isHex(value, length) {
  return typeof value === 'string' && value.length === length && !/[^0-9a-f]/.test(value)
}

function validSummary(summary) {
  return summary === null || (Array.isArray(summary) && summary.length === 2 &&
    Reflect.ownKeys(summary).length === 3 &&
    hasDataField(summary, '0') && hasDataField(summary, '1') &&
    isUint(summary[0]) && isUint(summary[1]))
}

function validateFields(record, requireHash) {
  if (record === null || typeof record !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(record))) {
    fail(400, 'invalid-audit')
  }
  const expected = requireHash || Object.hasOwn(record, 'hash') ? fields : fields.slice(0, -1)
  if (Reflect.ownKeys(record).length !== expected.length ||
      !expected.every(key => hasDataField(record, key))) {
    fail(400, 'invalid-audit')
  }
  const { timestamp, event, module, reason, peer, session, summary, previous } = record
  if (!isUint(timestamp) || !isUint(event) || event > 9 ||
      !(modules.has(module) || (module === '' && ((event >= 3 && event <= 6) || event === 9))) ||
      !(reason === 255 || (isUint(reason) && reason >= 1 && reason <= 14)) ||
      !isHex(peer, 32) || !isHex(session, 32) || !validSummary(summary) || !isHex(previous, 64)) {
    fail(400, 'invalid-audit')
  }
}

// All lengths and integers here are unsigned and use the shortest CBOR width.
function cborHead(major, value) {
  if (value < 24) return Buffer.of(major | value)
  if (value <= 0xff) return Buffer.of(major | 24, value)
  if (value <= 0xffff) {
    const bytes = Buffer.of(major | 25, 0, 0)
    bytes.writeUInt16BE(value, 1)
    return bytes
  }
  if (value <= 0xffffffff) {
    const bytes = Buffer.alloc(5, major | 26)
    bytes.writeUInt32BE(value, 1)
    return bytes
  }
  const bytes = Buffer.alloc(9, major | 27)
  bytes.writeBigUInt64BE(BigInt(value), 1)
  return bytes
}

function cborString(major, bytes) {
  return Buffer.concat([cborHead(major, bytes.length), bytes])
}

function computeHash({ timestamp, event, module, reason, peer, session, summary, previous }) {
  const previousBytes = Buffer.from(previous, 'hex')
  const summaryBytes = summary === null ? Buffer.alloc(0) : Buffer.concat([
    Buffer.of(0x82), cborHead(0, summary[0]), cborHead(0, summary[1]),
  ])
  return createHash('sha256').update(previousBytes).update(Buffer.concat([
    Buffer.of(0x88),
    cborHead(0, timestamp),
    cborHead(0, event),
    cborString(0x60, Buffer.from(module, 'utf8')),
    cborHead(0, reason),
    cborString(0x40, Buffer.from(peer, 'hex')),
    cborString(0x40, Buffer.from(session, 'hex')),
    cborString(0x40, summaryBytes),
    cborString(0x40, previousBytes),
  ])).digest('hex')
}

export function deviceAuditHash(record) {
  validateFields(record, false)
  return computeHash(record)
}

export function validateDeviceAuditRecord(record) {
  validateFields(record, true)
  const { event, module, reason, peer, session, summary, hash } = record
  if ((event >= 3 && event <= 6 && (peer !== zeroId || session !== zeroId || summary !== null)) ||
      (event === 7 && (module !== 'ui.branding' || (reason !== 6 && reason !== 7))) ||
      !isHex(hash, 64) || hash !== computeHash(record)) {
    fail(400, 'invalid-audit')
  }
  return record
}
