import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { validateOutages } from './registry/outages.mjs'
import { validateConfig } from './server/config.mjs'

const sites = new Set(['s1', 's2'])
const timestamp = '2024-02-29T00:00:00.123Z'
const entry = { site: 's1', lastConfirmedAt: timestamp }
const invalid = { message: 'Invalid configuration: collectionOutages' }

test('optional outages preserve timestamps and unknown times with Set or Map sites', () => {
  const entries = [entry, { site: 's2', lastConfirmedAt: null }]
  const expected = new Map([['s1', timestamp], ['s2', null]])
  for (const scope of [sites, new Map([['s1', {}], ['s2', {}]])]) {
    assert.deepEqual(validateOutages(undefined, scope), new Map())
    assert.deepEqual(validateOutages([], scope), new Map())
    assert.deepEqual(validateOutages(entries, scope), expected)
  }
})

test('outage validation rejects malformed entries, duplicate and unknown sites', () => {
  for (const value of [
    null, {}, '[]', 1, [null], [[]], Array(1),
    [{ site: 's1' }], [{ lastConfirmedAt: null }], [{ ...entry, extra: true }],
    [{ ...entry, [Symbol('extra')]: true }],
    [Object.create(entry)], [{ ...entry, site: 1 }], [{ ...entry, site: 'S1' }],
    [entry, { site: 's1', lastConfirmedAt: null }],
  ]) {
    assert.throws(() => validateOutages(value, sites), invalid)
  }
})

test('outage validation requires canonical UTC milliseconds and rejects future times', () => {
  for (const lastConfirmedAt of [
    undefined, 0, new Date(timestamp), '', '2023-02-29T00:00:00.123Z',
    '2024-02-29T24:00:00.000Z', '2024-02-29T00:00:00Z',
    '2024-02-29T00:00:00.1Z', '2024-02-29T00:00:00.1234Z',
    '2024-02-29T00:00:00.123+00:00', '2024-02-29T00:00:00.123z',
    timestamp + '\n', new Date(Date.now() + 60_000).toISOString(),
  ]) {
    assert.throws(() => validateOutages([{ ...entry, lastConfirmedAt }], sites), invalid)
  }
})

test('server configuration validates outages against configured sites', () => {
  const path = resolve('unused')
  const config = {
    origin: 'https://console.localhost:9443',
    reportPort: 9444,
    tls: { cert: path, key: path, deviceCa: path },
    db: path,
    ui: path,
    oidc: { issuer: 'https://login.example.org', ca: path, clientId: 'console', clientSecret: 'fixture' },
    organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 's1', label: 'Site 1' }],
    members: [],
    devices: [],
  }
  const expected = validateConfig(config)
  assert.deepEqual(validateConfig({ ...config, collectionOutages: [entry] }), expected)
  assert.throws(() => validateConfig({ ...config, collectionOutages: null }), invalid)
  assert.throws(() => validateConfig({
    ...config, collectionOutages: [{ ...entry, site: 's2' }],
  }), invalid)
})
