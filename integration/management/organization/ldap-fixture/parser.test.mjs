import assert from 'node:assert/strict'
import test from 'node:test'
import { parseDirectory } from './parser.mjs'

const dn = uid => `dn: uid=${uid},ou=people,dc=rete,dc=test`
const lines = (uid, subject, type, roles = [], order) => {
  const fields = {
    uid: [`uid: ${uid}`],
    employeeNumber: [`employeeNumber: ${subject}`],
    employeeType: [`employeeType: ${type}`],
    businessCategory: roles.map(role => `businessCategory: ${role}`),
  }
  const ordered = order ?? ['uid', 'employeeNumber', 'employeeType', 'businessCategory']
  return [dn(uid), ...ordered.flatMap(key => fields[key])]
}
const record = (uid, subject, type = 'active', roles = [], order) =>
  `${lines(uid, subject, type, roles, order).join('\n')}\n\n`
const payload = (...records) => Buffer.from(records.join(''))
const good = record('alice', 'synthetic-alice-01', 'active', ['reader'])
const rejects = value => assert.throws(() => parseDirectory(value),
  error => error instanceof Error && error.message === 'invalid-directory-payload')

test('accepts an empty Buffer only as a genuine empty successful snapshot', () => {
  const result = parseDirectory(Buffer.alloc(0))
  assert.ok(Array.isArray(result))
  assert.deepEqual(result, [])
})

test('parses canonical payloads into plain exact fields without uid', () => {
  const result = parseDirectory(payload(
    record('alice', 'synthetic-alice-01', 'active', ['reader', 'exporter']),
    record('bob', 'synthetic-bob-02', 'disabled', []),
  ))
  assert.deepEqual(result, [
    { subject: 'synthetic-alice-01', enabled: true, roles: ['reader', 'exporter'] },
    { subject: 'synthetic-bob-02', enabled: false, roles: [] },
  ])
  for (const entry of result) {
    assert.deepEqual(Reflect.ownKeys(entry).sort(), ['enabled', 'roles', 'subject'])
    assert.equal(Object.getPrototypeOf(entry), Object.prototype)
    assert.equal(Object.getPrototypeOf(entry.roles), Array.prototype)
    assert.equal('uid' in entry, false)
  }
  assert.deepEqual(parseDirectory(Buffer.from(good)), [
    { subject: 'synthetic-alice-01', enabled: true, roles: ['reader'] },
  ])
})

test('accepts varying field order after dn and preserves role order', () => {
  const first = record('alice', 'synthetic-alice-01', 'disabled', ['exporter', 'reader'],
    ['businessCategory', 'employeeType', 'employeeNumber', 'uid'])
  const second = record('bob', 'synthetic-bob-02', 'active', ['admin', 'reader'],
    ['employeeType', 'businessCategory', 'uid', 'employeeNumber'])
  assert.deepEqual(parseDirectory(payload(first, second)), [
    { subject: 'synthetic-alice-01', enabled: false, roles: ['exporter', 'reader'] },
    { subject: 'synthetic-bob-02', enabled: true, roles: ['admin', 'reader'] },
  ])
})

test('returns exact supplied roles without adding, dropping, or sorting them', () => {
  const roles = ['reader', 'exporter', 'auditor', 'a', 'z9-x']
  const [entry] = parseDirectory(payload(record('alice', 'synthetic-alice-01', 'active', roles)))
  assert.deepEqual(entry.roles, roles)
  assert.equal(entry.roles.includes('admin'), false)
})

test('accepts 32 entries, 8 distinct roles, and 40-character names', () => {
  const maxName = `a${'b'.repeat(39)}`
  assert.equal(maxName.length, 40)
  const roles = Array.from({ length: 8 }, (_, index) => `role-${index}`)
  const records = Array.from({ length: 32 }, (_, index) => record(
    index === 0 ? maxName : `u${index}`,
    index === 0 ? maxName : `s${index}`,
    'active',
    roles,
  ))
  const result = parseDirectory(payload(...records))
  assert.equal(result.length, 32)
  assert.deepEqual(result[0], { subject: maxName, enabled: true, roles })
  assert.deepEqual(result[31], { subject: 's31', enabled: true, roles })
  assert.deepEqual(parseDirectory(Buffer.from(record('a', 'z', 'disabled', ['a-']))), [
    { subject: 'z', enabled: false, roles: ['a-'] },
  ])
})

test('rejects non-buffers, binaries, and corrupted encoding', () => {
  for (const value of [undefined, null, 'dn: x\n\n', {}, 42, new Uint8Array(Buffer.from(good)), [good]]) {
    rejects(value)
  }
  for (const buffer of [
    Buffer.from(good.replaceAll('\n', '\r\n')),
    Buffer.from([...Buffer.from(good), 0x00]),
    Buffer.from([...Buffer.from(good), 0x80]),
    Buffer.from([...Buffer.from(good), 0x7f]),
    Buffer.from([...Buffer.from(good), 0x09]),
    Buffer.from([0xff, 0xfe]),
    Buffer.from('\n'),
    Buffer.from(' '),
    Buffer.from('\n\n'),
    Buffer.from(`\n${good}`),
    Buffer.from(`\ufeff${good}`),
  ]) rejects(buffer)
})

test('rejects malformed syntax, base64, escaped, multiline, referral, and trailing forms', () => {
  const bad = [
    good.replace('uid: alice', 'uid:: YWxpY2U='),
    good.replace('dn: uid=alice', 'dn:: dWlkPWFsaWNl'),
    good.replace('employeeNumber: synthetic-alice-01', 'employeeNumber:: c3ludGhldGlj'),
    good.replace('businessCategory: reader', 'businessCategory:: cmVhZGVy'),
    good.replace('dn: uid=alice,ou=people,dc=rete,dc=test', 'dn: uid=alice,OU=people,dc=rete,dc=test'),
    good.replace('dn: uid=alice,ou=people,dc=rete,dc=test', 'dn: uid=bob,ou=people,dc=rete,dc=test'),
    good.replace('dn: uid=alice,ou=people,dc=rete,dc=test', 'dn: uid=alice,ou=users,dc=rete,dc=test'),
    good.replace('dc=test', 'dc=test,dc=evil'),
    good.replace('dc=test', 'dc=test '),
    good.replace('dn: uid=alice,ou=people,dc=rete,dc=test', 'dn: uid=alice,ou=people,dc=rete,dc=test\n '),
    good.replace('uid: alice', 'uid: Alice'),
    good.replace('uid: alice', 'uid: 1alice'),
    good.replace('uid: alice', 'uid: -alice'),
    good.replace('uid: alice', 'uid: al_ice'),
    good.replace('uid: alice', 'uid: alice '),
    good.replace('uid: alice', 'uid:  alice'),
    good.replace('uid: alice', 'uid: alice,ou=evil'),
    good.replace('uid: alice', 'uid: alice\\,x'),
    good.replace('employeeNumber: synthetic-alice-01', 'employeeNumber: Synthetic-Alice-01'),
    good.replace('employeeNumber: synthetic-alice-01', `employeeNumber: ${'a'.repeat(41)}`),
    good.replace('employeeNumber: synthetic-alice-01', 'employeeNumber: synthetic alice'),
    good.replace('employeeType: active', 'employeeType: Active'),
    good.replace('employeeType: active', 'employeeType: enabled'),
    good.replace('employeeType: active', 'employeeType: active '),
    good.replace('employeeType: active', 'employeeType: true'),
    good.replace('businessCategory: reader', 'businessCategory: Reader'),
    good.replace('businessCategory: reader', 'businessCategory: role.read'),
    good.replace('businessCategory: reader', 'businessCategory: reader\nowner'),
    good.replace('businessCategory: reader', 'businessCategory: '),
    good.replace('businessCategory: reader', 'cn: reader'),
    good.replace('businessCategory: reader', 'BusinessCategory: reader'),
    good.replace('businessCategory: reader', '# businessCategory: reader'),
    good.replace('businessCategory: reader', ' businessCategory: reader'),
    good.replace('businessCategory: reader', 'businessCategory: reader\\20'),
    good.replace('businessCategory: reader', 'businessCategory: reader: extra'),
    `version: 1\n${good}`,
    'ref: ldap://127.0.0.1:1636/ou=people,dc=rete,dc=test??sub\n\n',
    `${good}ref: ldap://127.0.0.1:1636/ou=people,dc=rete,dc=test\n\n`,
    `${good}garbage\n\n`,
    good.slice(0, -1),
    `${good}\n`,
    good.replace('\n\n', '\n'),
    good.replace('employeeType: active\n', 'employeeType: active\n\n'),
  ].map(text => Buffer.from(text))
  for (const buffer of bad) rejects(buffer)
})

test('rejects missing fields and duplicate attributes, values, and subjects', () => {
  const base = lines('alice', 'synthetic-alice-01', 'active', ['reader'])
  for (const prefix of ['dn: ', 'uid: ', 'employeeNumber: ', 'employeeType: ']) {
    rejects(Buffer.from(`${base.filter(line => !line.startsWith(prefix)).join('\n')}\n\n`))
  }
  rejects(Buffer.from(`${dn('alice')}\n\n`))
  for (const extra of [
    'uid: alice', 'uid: bob', 'employeeNumber: synthetic-alice-01',
    'employeeNumber: synthetic-bob-02', 'employeeType: disabled', 'businessCategory: reader',
  ]) rejects(Buffer.from(`${[...base, extra].join('\n')}\n\n`))
  for (const pair of [
    [record('alice', 'synthetic-alice-01'), record('bob', 'synthetic-alice-01')],
    [record('alice', 'synthetic-alice-01'), record('alice', 'synthetic-bob-02')],
    [record('alice', 'synthetic-alice-01'), record('bob', 'synthetic-bob-02', 'active', ['reader', 'reader'])],
  ]) rejects(payload(...pair))
  const nineRoles = Array.from({ length: 9 }, (_, index) => `role-${index}`)
  rejects(payload(record('alice', 'synthetic-alice-01', 'active', nineRoles)))
  rejects(payload(...Array.from({ length: 33 }, (_, index) => record(`u${index}`, `s${index}`))))
})

test('rejects truncated, trailing, and oversized byte streams', () => {
  const single = Buffer.from(good)
  for (let length = 1; length < single.length; length++) rejects(single.subarray(0, length))
  rejects(Buffer.alloc(32769, 0x20))
  rejects(Buffer.alloc(1_000_000, 0x61))
  rejects(Buffer.concat([single, Buffer.alloc(40000, 0x0a)]))
})

test('throws one generic fixed error without leaking raw DN or values', () => {
  const inputs = [
    Buffer.from('dn: uid=secret-name,ou=people,dc=rete,dc=test\nuid: secret-name\nemployeeNumber: SECRET-VALUE\n\n'),
    Buffer.from(good.replace('active', 'Active')),
    Buffer.from('dn: uid=hidden-name,ou=people,dc=rete,dc=test\nref: ldap://hidden.example\n\n'),
  ]
  for (const input of inputs) {
    assert.throws(() => parseDirectory(input), error =>
      error instanceof Error && error.constructor === Error &&
      error.message === 'invalid-directory-payload' &&
      !/secret|hidden|rete|uid|synthetic/i.test(error.message))
  }
})
