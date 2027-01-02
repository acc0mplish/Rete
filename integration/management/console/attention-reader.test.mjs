import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createAttentionReader } from './attention-reader.mjs';

const SCHEMA = `
  CREATE TABLE console_telemetry_state (
    organization_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    binding TEXT NOT NULL,
    generation INTEGER NOT NULL,
    site TEXT NOT NULL,
    observed_at INTEGER,
    disk_total INTEGER,
    disk_free INTEGER,
    route TEXT,
    rtt_ms INTEGER,
    pairing TEXT,
    auth TEXT,
    error TEXT,
    applied_version INTEGER,
    last_sequence INTEGER NOT NULL,
    PRIMARY KEY (organization_id, device_id, binding)
  );
`;
const ORG = 'org-a';
const DEVICE = 'device-a';
const BINDING = 'binding-a';
const SITE = 'site-a';
const GENERATION = 3;

function readerFor(database) {
  return createAttentionReader({
    organizationId: ORG,
    withDatabase: read => read(database),
  });
}

function openDatabase(t) {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  return database;
}

function insertState(database, overrides = {}) {
  const row = {
    organization_id: ORG,
    device_id: DEVICE,
    binding: BINDING,
    generation: GENERATION,
    site: SITE,
    observed_at: Date.now(),
    error: 'update-failed',
    last_sequence: 7,
    ...overrides,
  };
  database.prepare(`
    INSERT INTO console_telemetry_state
      (organization_id, device_id, binding, generation, site, observed_at, error, last_sequence)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.organization_id, row.device_id, row.binding, row.generation, row.site,
    row.observed_at, row.error, row.last_sequence,
  );
}

function query(overrides = {}) {
  return { id: DEVICE, generation: GENERATION, site: SITE, sequence: 7, binding: BINDING, ...overrides };
}

test('returns a known telemetry error for a fresh matching state row', t => {
  const database = openDatabase(t);
  database.exec(SCHEMA);
  insertState(database);
  assert.equal(readerFor(database)(query()), 'update-failed');
});

test('returns null for null or unknown telemetry errors', t => {
  const database = openDatabase(t);
  database.exec(SCHEMA);
  insertState(database, { error: null });
  assert.equal(readerFor(database)(query()), null);
  database.exec('DELETE FROM console_telemetry_state');
  insertState(database, { error: 'something-else' });
  assert.equal(readerFor(database)(query()), null);
});

test('returns null when the server site moved in the same generation', t => {
  const database = openDatabase(t);
  database.exec(SCHEMA);
  insertState(database, { site: 'site-old' });
  assert.equal(readerFor(database)(query({ site: 'site-new' })), null);
  assert.equal(readerFor(database)(query({ site: 'site-old' })), 'update-failed');
});

test('returns null when the telemetry sequence changed', t => {
  const database = openDatabase(t);
  database.exec(SCHEMA);
  insertState(database, { last_sequence: 8 });
  assert.equal(readerFor(database)(query({ sequence: 7 })), null);
  assert.equal(readerFor(database)(query({ sequence: 8 })), 'update-failed');
});

test('returns null for stale or future observations', t => {
  const database = openDatabase(t);
  database.exec(SCHEMA);
  insertState(database, { observed_at: Date.now() - 300001 });
  assert.equal(readerFor(database)(query()), null);
  database.exec('DELETE FROM console_telemetry_state');
  insertState(database, { observed_at: Date.now() + 60000 });
  assert.equal(readerFor(database)(query()), null);
});

test('returns null before the telemetry table exists and retries after it is created', t => {
  const database = openDatabase(t);
  const read = readerFor(database);
  assert.equal(read(query()), null);
  database.exec(SCHEMA);
  insertState(database);
  assert.equal(read(query()), 'update-failed');
  assert.equal(read(query()), 'update-failed');
});

test('caches the prepared statement after a successful prepare', t => {
  let prepares = 0;
  const database = {
    prepare(sql) {
      prepares += 1;
      assert.match(sql, /^\s*SELECT error\s+FROM console_telemetry_state/);
      return { get: () => ({ error: 'disk-low' }) };
    },
  };
  const read = createAttentionReader({
    organizationId: ORG,
    withDatabase: operation => operation(database),
  });
  assert.equal(read(query()), 'disk-low');
  assert.equal(read(query()), 'disk-low');
  assert.equal(prepares, 1);
  t.diagnostic('statement prepared once');
});
