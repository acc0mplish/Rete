import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { RequestError } from '../server/http.mjs';
import { telemetry, ingestTelemetry } from './telemetry.mjs';

const NOW = 1_800_000_000_000;
const FP1 = 'a'.repeat(64);
const FP2 = 'b'.repeat(64);
const PERMISSIONS = Object.freeze({
  desktop: true,
  virtualDisplay: false,
  window: true,
  terminal: false,
  fileTransfer: true,
  privacy: false,
  requireOtp: true,
});
const INITIAL_CHANGED = ['desktop', 'window', 'fileTransfer', 'requireOtp'];

function observation(overrides = {}) {
  return {
    id: 'pc1',
    generation: 1,
    sequence: 1,
    observedAt: NOW,
    disk: { totalBytes: 1_000_000, freeBytes: 250_000 },
    route: 'direct',
    rttMs: 18,
    pairing: 'paired',
    auth: 'verified',
    error: null,
    appliedVersion: null,
    ...overrides,
  };
}

function createHarness() {
  const db = new DatabaseSync(':memory:');
  const state = {
    db,
    now: NOW,
    config: { organization: { id: 'org1' } },
    devices: new Map([
      ['pc1', { id: 'pc1', name: 'PC 1', site: 'site-a', generation: 1 }],
      ['pc2', { id: 'pc2', name: 'PC 2', site: 'site-b', generation: 1 }],
      ['pc3', { id: 'pc3', name: 'PC 3', site: 'site-a', generation: 1 }],
    ]),
    bindings: new Map([
      ['pc1', { binding: 'binding-pc1-a', fingerprint: FP1, sequence: 1, hasReport: true, suspended: false }],
      ['pc2', { binding: 'binding-pc2-a', fingerprint: FP2, sequence: 1, hasReport: false, suspended: false }],
      ['pc3', { binding: 'binding-pc3-a', fingerprint: FP2, sequence: 0, hasReport: false, suspended: false }],
    ]),
    bindingCounter: 0,
    members: {
      admin: { role: 'admin', sites: ['site-a', 'site-b'] },
      viewer: { role: 'viewer', sites: ['site-a'] },
      outsider: { role: 'viewer', sites: ['site-c'] },
    },
  };
  state.activeRecord = id => {
    const device = state.devices.get(id);
    const binding = state.bindings.get(id);
    if (!device || !binding) return null;
    return {
      id: device.id,
      site: device.site,
      generation: device.generation,
      binding: binding.binding,
      sequence: binding.sequence,
      hasReport: binding.hasReport,
      suspended: binding.suspended,
    };
  };
  state.registry = {
    consoleDevice(member, id) {
      if (!member) throw new RequestError(401, 'unauthenticated');
      const configured = state.members[member.id];
      if (!configured) throw new RequestError(403, 'no-membership');
      const device = state.devices.get(id);
      if (!device || !configured.sites.includes(device.site)) {
        throw new RequestError(404, 'not-found');
      }
      const record = state.activeRecord(id);
      if (!record) throw new RequestError(404, 'not-found');
      return record;
    },
    consoleBinding(id, generation, fingerprint) {
      const record = state.activeRecord(id);
      const binding = state.bindings.get(id);
      if (!record || record.generation !== generation || !binding ||
          binding.fingerprint !== fingerprint) {
        throw new RequestError(403, 'forbidden');
      }
      return record;
    },
  };
  state.setSequence = (id, generation, sequence) => {
    const device = state.devices.get(id);
    const binding = state.bindings.get(id);
    if (!device || device.generation !== generation || !binding) {
      throw new Error('missing binding');
    }
    binding.sequence = sequence;
  };
  state.setBinding = (id, patch) => {
    const binding = state.bindings.get(id);
    if (!binding) throw new Error('missing binding');
    Object.assign(binding, patch);
  };
  state.install = (id, generation, site, fingerprint, sequence = 1,
    { hasReport = true, suspended = false } = {}) => {
    const existing = state.devices.get(id) ?? { id, name: id, site, generation };
    state.devices.set(id, { ...existing, site, generation });
    state.bindingCounter += 1;
    state.bindings.set(id, {
      binding: `binding-${id}-${state.bindingCounter}`,
      fingerprint,
      sequence,
      hasReport,
      suspended,
    });
  };
  state.moveSite = (id, site) => {
    const device = state.devices.get(id);
    const binding = state.bindings.get(id);
    if (!device || !binding) throw new Error('missing binding');
    state.devices.set(id, { ...device, site });
    state.bindingCounter += 1;
    state.bindings.set(id, {
      binding: `binding-${id}-${state.bindingCounter}`,
      fingerprint: binding.fingerprint,
      sequence: binding.sequence,
      hasReport: false,
      suspended: binding.suspended,
    });
  };
  state.env = now => ({ db, registry: state.registry, config: state.config, now: now ?? state.now });
  state.context = (memberId, now = state.now) => {
    const admin = state.members[memberId]?.role === 'admin';
    const audits = [];
    return {
      db,
      member: { id: memberId },
      session: { principal: { id: memberId } },
      registry: state.registry,
      config: state.config,
      sessionRevision: 'session',
      now,
      admin,
      audits,
      audit(event, target, summary) {
        audits.push({ event, target, summary });
      },
      requireAdmin() {
        if (!admin) throw new RequestError(403, 'forbidden');
      },
    };
  };
  return state;
}

function expectError(fn, status, code) {
  assert.throws(fn, error => {
    assert.ok(error instanceof RequestError);
    assert.equal(error.status, status);
    if (code !== undefined) assert.equal(error.code, code);
    return true;
  });
}

test('ingest stores scoped telemetry and read reports freshness and defaults', () => {
  const h = createHarness();
  const result = ingestTelemetry(h.env(), observation(), FP1);
  assert.deepEqual(result, { version: 0, permissions: null });

  const view = telemetry(h.context('admin'), 'telemetry.read', { id: 'pc1' });
  assert.deepEqual(view, {
    id: 'pc1',
    generation: 1,
    observedAt: NOW,
    stale: false,
    disk: { totalBytes: 1_000_000, freeBytes: 250_000 },
    route: 'direct',
    rttMs: 18,
    pairing: 'paired',
    auth: 'verified',
    error: null,
    version: 0,
    permissions: null,
    appliedVersion: null,
    history: [],
  });
  assert.equal(Object.hasOwn(view, 'binding'), false);

  const stale = telemetry(h.context('admin', NOW + 5 * 60 * 1000 + 1), 'telemetry.read', { id: 'pc1' });
  assert.equal(stale.stale, true);

  const viewer = telemetry(h.context('viewer'), 'telemetry.read', { id: 'pc1' });
  assert.equal(viewer.generation, null);
  assert.equal(viewer.observedAt, NOW);
  assert.equal(viewer.disk.freeBytes, 250_000);
  assert.equal(viewer.version, null);
  assert.equal(viewer.permissions, null);
  assert.equal(viewer.appliedVersion, null);
  assert.deepEqual(viewer.history, []);
  assert.equal(JSON.stringify(viewer).includes('binding-pc1-a'), false);

  expectError(() => telemetry(h.context('viewer'), 'telemetry.read', { id: 'pc2' }), 403, 'forbidden');
  expectError(() => telemetry(h.context('outsider'), 'telemetry.read', { id: 'pc2' }), 403, 'forbidden');
  expectError(() => telemetry(h.context('nobody'), 'telemetry.read', { id: 'pc1' }), 403, 'forbidden');
});

test('ingest rejects malformed payloads, invalid nulls, and unbounded values', () => {
  const h = createHarness();
  const extra = observation();
  extra.extra = true;
  const missing = observation();
  delete missing.error;
  const cases = [
    null,
    [],
    extra,
    missing,
    observation({ id: 'bad id' }),
    observation({ generation: 0 }),
    observation({ generation: 1.5 }),
    observation({ generation: Number.MAX_SAFE_INTEGER + 1 }),
    observation({ sequence: -1 }),
    observation({ sequence: Number.MAX_SAFE_INTEGER + 1 }),
    observation({ observedAt: NOW + 1.5 }),
    observation({ observedAt: NOW + 10 * 60 * 1000 }),
    observation({ observedAt: NOW - 8 * 24 * 60 * 60 * 1000 }),
    observation({ disk: { totalBytes: 100, freeBytes: 101 } }),
    observation({ disk: { totalBytes: 0, freeBytes: 0 } }),
    observation({ disk: { totalBytes: 100, freeBytes: 10, extra: 1 } }),
    observation({ disk: 'disk' }),
    observation({ route: 'mesh' }),
    observation({ rttMs: -1 }),
    observation({ rttMs: 600_001 }),
    observation({ pairing: 'unknown' }),
    observation({ auth: 'trusted' }),
    observation({ error: 'boom' }),
    observation({ appliedVersion: -1 }),
    observation({ appliedVersion: '1' }),
  ];
  for (const body of cases) {
    expectError(() => ingestTelemetry(h.env(), body, FP1), 400, 'invalid-telemetry');
  }

  for (const body of [
    observation({ disk: null, route: null, rttMs: null, pairing: null, auth: null, error: null }),
    observation({ error: 'disk-low', auth: 'pending', pairing: 'unpaired', route: 'relay', rttMs: 0 }),
    observation({ appliedVersion: 0 }),
  ]) {
    const fresh = createHarness();
    assert.equal(typeof ingestTelemetry(fresh.env(), body, FP1).version, 'number');
  }

  expectError(() => ingestTelemetry(h.env(), observation(), 'A'.repeat(64)), 403, 'forbidden');
});

test('ingest enforces current binding sequence, fingerprint, and monotonic timestamps', () => {
  const h = createHarness();
  expectError(() => ingestTelemetry(h.env(), observation(), FP2), 403, 'forbidden');
  expectError(() => ingestTelemetry(h.env(), observation({ generation: 2 }), FP1), 403, 'forbidden');

  h.setSequence('pc1', 1, 2);
  expectError(() => ingestTelemetry(h.env(), observation({ sequence: 1 }), FP1), 409, 'stale-sequence');
  expectError(() => ingestTelemetry(h.env(), observation({ sequence: 3 }), FP1), 409, 'sequence-mismatch');

  assert.equal(ingestTelemetry(h.env(), observation({ sequence: 2, observedAt: NOW - 60_000 }), FP1).version, 0);
  expectError(() => ingestTelemetry(h.env(), observation({ sequence: 2, observedAt: NOW - 120_000 }), FP1),
    409, 'stale-observation');
  assert.equal(ingestTelemetry(h.env(),
    observation({ sequence: 2, observedAt: NOW - 60_000 }), FP1).version, 0);

  h.setSequence('pc1', 1, 3);
  assert.equal(ingestTelemetry(h.env(), observation({ sequence: 3, observedAt: NOW - 30_000 }), FP1).version, 0);

  h.setSequence('pc1', 1, 1);
  expectError(() => ingestTelemetry(h.env(), observation({ sequence: 1, observedAt: NOW }), FP1),
    409, 'stale-sequence');

  const nullBinding = {
    ...h.env(),
    registry: {
      consoleBinding: () => null,
      consoleDevice: () => ({ device: { id: 'pc1', site: { id: 'site-a' } } }),
    },
  };
  expectError(() => ingestTelemetry(nullBinding, observation({ sequence: 2 }), FP1), 403, 'forbidden');
});

test('permissions writes require admin, exact allowlisted booleans, and optimistic versions', () => {
  const h = createHarness();
  ingestTelemetry(h.env(), observation(), FP1);

  const viewer = h.context('viewer');
  expectError(() => telemetry(viewer, 'telemetry.permissions', {
    id: 'pc1', generation: 1, version: 0, permissions: PERMISSIONS,
  }), 403, 'forbidden');
  assert.equal(viewer.audits.length, 0);

  const admin = h.context('admin');
  const written = telemetry(admin, 'telemetry.permissions', {
    id: 'pc1', generation: 1, version: 0, permissions: PERMISSIONS,
  });
  assert.equal(written.version, 1);
  assert.deepEqual(written.permissions, PERMISSIONS);
  assert.equal(written.appliedVersion, null);
  assert.deepEqual(written.history, [{
    at: NOW,
    event: 'permissions-requested',
    requestedVersion: 1,
    changedPermissions: INITIAL_CHANGED,
  }]);
  assert.equal(JSON.stringify(written).includes('binding-pc1-a'), false);
  assert.equal(admin.audits.length, 1);
  assert.equal(admin.audits[0].event, 'telemetry.permissions.requested');
  assert.equal(admin.audits[0].target, 'pc1');
  assert.equal(typeof admin.audits[0].summary, 'string');

  expectError(() => telemetry(admin, 'telemetry.permissions', {
    id: 'pc1', generation: 1, version: 0, permissions: PERMISSIONS,
  }), 409, 'stale-version');
  expectError(() => telemetry(admin, 'telemetry.permissions', {
    id: 'pc1', generation: 2, version: 1, permissions: PERMISSIONS,
  }), 409, 'stale-generation');

  const invalidPayloads = [
    { id: 'pc1', generation: 1, version: 1, permissions: { ...PERMISSIONS, extra: true } },
    { id: 'pc1', generation: 1, version: 1, permissions: { ...PERMISSIONS, desktop: 1 } },
    { id: 'pc1', generation: 1, version: 1, permissions: { desktop: true } },
    { id: 'pc1', generation: 1, version: 1, permissions: PERMISSIONS, extra: true },
    { id: 'pc1', generation: 1, version: -1, permissions: PERMISSIONS },
    { id: 'pc1', generation: 0, version: 1, permissions: PERMISSIONS },
  ];
  for (const payload of invalidPayloads) {
    expectError(() => telemetry(admin, 'telemetry.permissions', payload), 400, 'invalid-telemetry');
  }

  const nextPermissions = { ...PERMISSIONS, desktop: false, terminal: true };
  const second = telemetry(admin, 'telemetry.permissions', {
    id: 'pc1', generation: 1, version: 1, permissions: nextPermissions,
  });
  assert.equal(second.version, 2);
  assert.deepEqual(second.permissions, nextPermissions);
  assert.equal(second.appliedVersion, null);
  assert.equal(admin.audits.length, 2);
  assert.equal(second.history.length, 2);
  assert.deepEqual(second.history, [
    {
      at: NOW,
      event: 'permissions-requested',
      requestedVersion: 1,
      changedPermissions: INITIAL_CHANGED,
    },
    {
      at: NOW,
      event: 'permissions-requested',
      requestedVersion: 2,
      changedPermissions: ['desktop', 'terminal'],
    },
  ]);
});

test('host-confirmed applied versions are never inferred from requests', () => {
  const h = createHarness();
  ingestTelemetry(h.env(), observation(), FP1);
  const admin = h.context('admin');
  telemetry(admin, 'telemetry.permissions', {
    id: 'pc1', generation: 1, version: 0, permissions: PERMISSIONS,
  });

  h.setSequence('pc1', 1, 2);
  const synced = ingestTelemetry(h.env(),
    observation({ sequence: 2, observedAt: NOW + 1_000, appliedVersion: 1 }), FP1);
  assert.deepEqual(synced, { version: 1, permissions: PERMISSIONS });

  const confirmed = telemetry(admin, 'telemetry.read', { id: 'pc1' });
  assert.equal(confirmed.appliedVersion, 1);
  assert.equal(confirmed.version, 1);
  assert.deepEqual(confirmed.history, [
    {
      at: NOW,
      event: 'permissions-requested',
      requestedVersion: 1,
      changedPermissions: INITIAL_CHANGED,
    },
    {
      at: NOW + 1_000,
      event: 'version-applied',
      requestedVersion: 1,
      appliedVersion: 1,
    },
  ]);

  const nextPermissions = { ...PERMISSIONS, desktop: false };
  const requested = telemetry(admin, 'telemetry.permissions', {
    id: 'pc1', generation: 1, version: 1, permissions: nextPermissions,
  });
  assert.equal(requested.version, 2);
  assert.equal(requested.appliedVersion, 1);
  assert.deepEqual(requested.permissions, nextPermissions);
  assert.deepEqual(requested.history.at(-1), {
    at: NOW,
    event: 'permissions-requested',
    requestedVersion: 2,
    changedPermissions: ['desktop'],
  });

  h.setSequence('pc1', 1, 3);
  const pending = ingestTelemetry(h.env(),
    observation({ sequence: 3, observedAt: NOW + 2_000, appliedVersion: null }), FP1);
  assert.deepEqual(pending, { version: 2, permissions: nextPermissions });
  const cleared = telemetry(admin, 'telemetry.read', { id: 'pc1' });
  assert.equal(cleared.appliedVersion, null);

  h.setSequence('pc1', 1, 4);
  ingestTelemetry(h.env(), observation({ sequence: 4, observedAt: NOW + 3_000, appliedVersion: 2 }), FP1);
  const final = telemetry(admin, 'telemetry.read', { id: 'pc1' });
  assert.equal(final.appliedVersion, 2);
  assert.equal(final.history.filter(entry => entry.event === 'version-applied').length, 2);
  assert.deepEqual(final.history.at(-1), {
    at: NOW + 3_000,
    event: 'version-applied',
    requestedVersion: 2,
    appliedVersion: 2,
  });
});

test('applied versions reject future and regressing values', () => {
  const h = createHarness();
  const admin = h.context('admin');
  ingestTelemetry(h.env(), observation({ observedAt: NOW - 2_000 }), FP1);
  telemetry(admin, 'telemetry.permissions', {
    id: 'pc1', generation: 1, version: 0, permissions: PERMISSIONS,
  });

  h.setSequence('pc1', 1, 2);
  expectError(() => ingestTelemetry(h.env(),
    observation({ sequence: 2, observedAt: NOW + 1_000, appliedVersion: 2 }), FP1),
  409, 'invalid-applied-version');
  ingestTelemetry(h.env(),
    observation({ sequence: 2, observedAt: NOW + 1_000, appliedVersion: 1 }), FP1);

  h.setSequence('pc1', 1, 3);
  expectError(() => ingestTelemetry(h.env(),
    observation({ sequence: 3, observedAt: NOW + 2_000, appliedVersion: 2 }), FP1),
  409, 'invalid-applied-version');
  h.setSequence('pc1', 1, 4);
  expectError(() => ingestTelemetry(h.env(),
    observation({ sequence: 4, observedAt: NOW + 3_000, appliedVersion: 0 }), FP1),
  409, 'invalid-applied-version');

  const view = telemetry(admin, 'telemetry.read', { id: 'pc1' });
  assert.equal(view.appliedVersion, 1);
  assert.equal(view.observedAt, NOW + 1_000);
  assert.equal(view.history.filter(entry => entry.event === 'version-applied').length, 1);
});

test('confirmed applied version watermark survives null observations and rejects regressions', () => {
  const h = createHarness();
  const admin = h.context('admin');
  ingestTelemetry(h.env(), observation(), FP1);
  telemetry(admin, 'telemetry.permissions', {
    id: 'pc1', generation: 1, version: 0, permissions: PERMISSIONS,
  });
  h.setSequence('pc1', 1, 2);
  ingestTelemetry(h.env(), observation({
    sequence: 2, observedAt: NOW + 1_000, appliedVersion: 1,
  }), FP1);
  assert.equal(telemetry(admin, 'telemetry.read', { id: 'pc1' }).appliedVersion, 1);

  h.setSequence('pc1', 1, 3);
  ingestTelemetry(h.env(), observation({
    sequence: 3, observedAt: NOW + 2_000, appliedVersion: null,
  }), FP1);
  const cleared = telemetry(admin, 'telemetry.read', { id: 'pc1' });
  assert.equal(cleared.appliedVersion, null);
  assert.equal(cleared.history.filter(entry => entry.event === 'version-applied').length, 1);
  const stored = h.db.prepare(`
    SELECT applied_version, confirmed_applied_version FROM console_telemetry_state
    WHERE organization_id = ? AND device_id = ? AND binding = ?
  `).get('org1', 'pc1', h.bindings.get('pc1').binding);
  assert.deepEqual({ ...stored }, { applied_version: null, confirmed_applied_version: 1 });

  h.setSequence('pc1', 1, 4);
  expectError(() => ingestTelemetry(h.env(), observation({
    sequence: 4, observedAt: NOW + 3_000, appliedVersion: 0,
  }), FP1), 409, 'invalid-applied-version');
  const afterReject = telemetry(admin, 'telemetry.read', { id: 'pc1' });
  assert.equal(afterReject.observedAt, NOW + 2_000);
  assert.equal(afterReject.appliedVersion, null);

  ingestTelemetry(h.env(), observation({
    sequence: 4, observedAt: NOW + 3_000, appliedVersion: 1,
  }), FP1);
  const repeated = telemetry(admin, 'telemetry.read', { id: 'pc1' });
  assert.equal(repeated.appliedVersion, 1);
  assert.equal(repeated.history.filter(entry => entry.event === 'version-applied').length, 1);

  telemetry(admin, 'telemetry.permissions', {
    id: 'pc1', generation: 1, version: 1, permissions: { ...PERMISSIONS, desktop: false },
  });
  h.setSequence('pc1', 1, 5);
  ingestTelemetry(h.env(), observation({
    sequence: 5, observedAt: NOW + 4_000, appliedVersion: 2,
  }), FP1);
  const next = telemetry(admin, 'telemetry.read', { id: 'pc1' });
  assert.equal(next.appliedVersion, 2);
  assert.equal(next.history.filter(entry => entry.event === 'version-applied').length, 2);
  h.setSequence('pc1', 1, 6);
  expectError(() => ingestTelemetry(h.env(), observation({
    sequence: 6, observedAt: NOW + 5_000, appliedVersion: 1,
  }), FP1), 409, 'invalid-applied-version');
});

test('policy writes require a fresh reported unsuspended observation', () => {
  const h = createHarness();
  const admin = h.context('admin');

  expectError(() => telemetry(admin, 'telemetry.permissions', {
    id: 'pc1', generation: 1, version: 0, permissions: PERMISSIONS,
  }), 409, 'stale-telemetry');
  expectError(() => telemetry(admin, 'telemetry.permissions', {
    id: 'pc3', generation: 1, version: 0, permissions: PERMISSIONS,
  }), 409, 'no-report');

  ingestTelemetry(h.env(), observation(), FP1);
  h.setBinding('pc1', { suspended: true });
  expectError(() => telemetry(admin, 'telemetry.permissions', {
    id: 'pc1', generation: 1, version: 0, permissions: PERMISSIONS,
  }), 409, 'suspended');
  h.setBinding('pc1', { suspended: false });

  h.setBinding('pc1', { hasReport: false });
  expectError(() => telemetry(admin, 'telemetry.permissions', {
    id: 'pc1', generation: 1, version: 0, permissions: PERMISSIONS,
  }), 409, 'no-report');
  h.setBinding('pc1', { hasReport: true });

  h.setSequence('pc1', 1, 2);
  expectError(() => telemetry(admin, 'telemetry.permissions', {
    id: 'pc1', generation: 1, version: 0, permissions: PERMISSIONS,
  }), 409, 'stale-telemetry');
  h.setSequence('pc1', 1, 1);

  expectError(() => telemetry(h.context('admin', NOW + 5 * 60 * 1000 + 1),
    'telemetry.permissions', {
      id: 'pc1', generation: 1, version: 0, permissions: PERMISSIONS,
    }), 409, 'stale-telemetry');
  assert.equal(admin.audits.length, 0);

  const written = telemetry(admin, 'telemetry.permissions', {
    id: 'pc1', generation: 1, version: 0, permissions: PERMISSIONS,
  });
  assert.equal(written.version, 1);
  assert.equal(admin.audits.length, 1);
});

test('ingest denies unreported and suspended bindings before persistence or policy reads', () => {
  const h = createHarness();
  const admin = h.context('admin');
  telemetry(admin, 'telemetry.read', { id: 'pc3' });
  h.db.prepare(`
    INSERT INTO console_telemetry_policy
      (organization_id, device_id, binding, generation, site, version, permissions, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run('org1', 'pc3', h.bindings.get('pc3').binding, 1, 'site-a', 1, '{bad json', NOW);

  expectError(() => ingestTelemetry(h.env(), observation({
    id: 'pc3', sequence: 0, observedAt: NOW,
  }), FP2), 409, 'no-report');
  assert.equal(h.db.prepare(
    'SELECT COUNT(*) AS count FROM console_telemetry_state WHERE device_id = ?').get('pc3').count, 0);
  assert.equal(h.db.prepare(
    'SELECT COUNT(*) AS count FROM console_telemetry_observation WHERE device_id = ?')
    .get('pc3').count, 0);

  ingestTelemetry(h.env(), observation(), FP1);
  h.setBinding('pc1', { suspended: true });
  expectError(() => ingestTelemetry(h.env(), observation({
    sequence: 2, observedAt: NOW + 1_000,
  }), FP1), 409, 'suspended');
  assert.equal(h.db.prepare(
    'SELECT COUNT(*) AS count FROM console_telemetry_observation WHERE device_id = ?')
    .get('pc1').count, 1);
  const state = h.db.prepare(
    'SELECT last_sequence, observed_at FROM console_telemetry_state WHERE device_id = ?').get('pc1');
  assert.equal(state.last_sequence, 1);
  assert.equal(state.observed_at, NOW);
});

test('idempotent replays add no events and conflicting replays are rejected', () => {
  const h = createHarness();
  const admin = h.context('admin');
  ingestTelemetry(h.env(), observation(), FP1);
  telemetry(admin, 'telemetry.permissions', {
    id: 'pc1', generation: 1, version: 0, permissions: PERMISSIONS,
  });
  h.setSequence('pc1', 1, 2);
  const body = observation({ sequence: 2, observedAt: NOW + 1_000, appliedVersion: 1 });
  assert.deepEqual(ingestTelemetry(h.env(), body, FP1), { version: 1, permissions: PERMISSIONS });
  const countBefore = h.db.prepare(
    'SELECT COUNT(*) AS count FROM console_telemetry_observation').get().count;
  const replay = ingestTelemetry(h.env(), { ...body }, FP1);
  assert.deepEqual(replay, { version: 1, permissions: PERMISSIONS });
  assert.equal(h.db.prepare(
    'SELECT COUNT(*) AS count FROM console_telemetry_observation').get().count, countBefore);
  const view = telemetry(admin, 'telemetry.read', { id: 'pc1' });
  assert.equal(view.history.filter(entry => entry.event === 'version-applied').length, 1);

  expectError(() => ingestTelemetry(h.env(), { ...body, route: 'relay' }, FP1), 409, 'conflict');
  expectError(() => ingestTelemetry(h.env(), { ...body, observedAt: NOW + 1_500 }, FP1), 409, 'conflict');
  assert.equal(h.db.prepare(
    'SELECT COUNT(*) AS count FROM console_telemetry_observation').get().count, countBefore);
  assert.equal(telemetry(admin, 'telemetry.read', { id: 'pc1' }).route, 'direct');
  const rows = h.db.prepare(`
    SELECT requested_version, applied_version FROM console_telemetry_observation
    WHERE device_id = ? ORDER BY sequence_id
  `).all('pc1');
  assert.deepEqual(rows.map(row => ({ ...row })), [
    { requested_version: null, applied_version: null },
    { requested_version: 1, applied_version: 1 },
  ]);
});

test('stale is reported when binding sequence differs, report is absent, or device is suspended', () => {
  const h = createHarness();
  const admin = h.context('admin');
  ingestTelemetry(h.env(), observation(), FP1);
  assert.equal(telemetry(admin, 'telemetry.read', { id: 'pc1' }).stale, false);

  h.setSequence('pc1', 1, 2);
  assert.equal(telemetry(admin, 'telemetry.read', { id: 'pc1' }).stale, true);
  h.setSequence('pc1', 1, 1);

  h.setBinding('pc1', { hasReport: false });
  assert.equal(telemetry(admin, 'telemetry.read', { id: 'pc1' }).stale, true);
  h.setBinding('pc1', { hasReport: true });

  h.setBinding('pc1', { suspended: true });
  assert.equal(telemetry(admin, 'telemetry.read', { id: 'pc1' }).stale, true);
  h.setBinding('pc1', { suspended: false });
  assert.equal(telemetry(admin, 'telemetry.read', { id: 'pc1' }).stale, false);
});

test('binding is part of every key and same-generation site moves require a fresh report', () => {
  const h = createHarness();
  const admin = h.context('admin');
  ingestTelemetry(h.env(), observation(), FP1);
  h.setSequence('pc1', 1, 2);
  ingestTelemetry(h.env(), observation({
    sequence: 2, observedAt: NOW + 1_000, route: 'relay', error: 'disk-low',
  }), FP1);
  telemetry(admin, 'telemetry.permissions', {
    id: 'pc1', generation: 1, version: 0, permissions: PERMISSIONS,
  });
  h.setSequence('pc1', 1, 3);
  ingestTelemetry(h.env(), observation({
    sequence: 3, observedAt: NOW + 2_000, appliedVersion: 1, route: 'relay',
  }), FP1);
  const before = telemetry(admin, 'telemetry.read', { id: 'pc1' });
  assert.equal(before.version, 1);
  assert.equal(before.appliedVersion, 1);
  assert.equal(before.history.length, 2);
  assert.deepEqual(before.history, [
    {
      at: NOW,
      event: 'permissions-requested',
      requestedVersion: 1,
      changedPermissions: INITIAL_CHANGED,
    },
    {
      at: NOW + 2_000,
      event: 'version-applied',
      requestedVersion: 1,
      appliedVersion: 1,
    },
  ]);
  const original = h.bindings.get('pc1');
  const observations = h.db.prepare(`
    SELECT sequence, requested_version, applied_version FROM console_telemetry_observation
    WHERE organization_id = ? AND device_id = ? AND binding = ? ORDER BY sequence_id
  `).all('org1', 'pc1', original.binding);
  assert.deepEqual(observations.map(row => ({ ...row })), [
    { sequence: 1, requested_version: null, applied_version: null },
    { sequence: 2, requested_version: null, applied_version: null },
    { sequence: 3, requested_version: 1, applied_version: 1 },
  ]);

  h.moveSite('pc1', 'site-b');
  const movedBinding = h.bindings.get('pc1');
  assert.equal(movedBinding.fingerprint, FP1);
  assert.equal(movedBinding.sequence, 3);
  assert.equal(movedBinding.hasReport, false);
  assert.notEqual(movedBinding.binding, original.binding);
  assert.equal(telemetry(h.context('admin'), 'telemetry.read', { id: 'pc1' }).stale, true);
  expectError(() => telemetry(h.context('viewer'), 'telemetry.read', { id: 'pc1' }), 403, 'forbidden');
  const moved = telemetry(admin, 'telemetry.read', { id: 'pc1' });
  assert.equal(moved.generation, 1);
  assert.equal(moved.observedAt, null);
  assert.equal(moved.route, null);
  assert.equal(moved.error, null);
  assert.equal(moved.version, 0);
  assert.equal(moved.permissions, null);
  assert.equal(moved.appliedVersion, null);
  assert.deepEqual(moved.history, []);

  expectError(() => ingestTelemetry(h.env(), observation({
    sequence: 3, observedAt: NOW + 3_000, route: 'direct', error: 'permission-required',
  }), FP1), 409, 'no-report');
  expectError(() => telemetry(admin, 'telemetry.permissions', {
    id: 'pc1', generation: 1, version: 0, permissions: PERMISSIONS,
  }), 409, 'no-report');
  assert.equal(h.db.prepare(
    'SELECT COUNT(*) AS count FROM console_telemetry_state WHERE device_id = ? AND binding = ?')
    .get('pc1', movedBinding.binding).count, 0);
  assert.equal(h.db.prepare(
    'SELECT COUNT(*) AS count FROM console_telemetry_observation WHERE device_id = ? AND binding = ?')
    .get('pc1', movedBinding.binding).count, 0);

  h.setBinding('pc1', { hasReport: true });
  const resumed = ingestTelemetry(h.env(), observation({
    sequence: 3, observedAt: NOW + 3_000, route: 'direct', error: 'permission-required',
  }), FP1);
  assert.deepEqual(resumed, { version: 0, permissions: null });
  assert.equal(telemetry(admin, 'telemetry.read', { id: 'pc1' }).stale, false);

  h.moveSite('pc1', 'site-a');
  const returned = telemetry(admin, 'telemetry.read', { id: 'pc1' });
  assert.equal(returned.generation, 1);
  assert.equal(returned.observedAt, null);
  assert.equal(returned.route, null);
  assert.equal(returned.error, null);
  assert.equal(returned.version, 0);
  assert.equal(returned.permissions, null);
  assert.equal(returned.appliedVersion, null);
  assert.deepEqual(returned.history, []);
  assert.equal(JSON.stringify(returned).includes('binding-'), false);

  const viewerReturned = telemetry(h.context('viewer'), 'telemetry.read', { id: 'pc1' });
  assert.equal(viewerReturned.generation, null);
  assert.equal(viewerReturned.observedAt, null);
  assert.equal(viewerReturned.stale, true);
  expectError(() => ingestTelemetry(h.env(), observation({
    sequence: 3, observedAt: NOW + 4_000,
  }), FP1), 409, 'no-report');
  h.setBinding('pc1', { hasReport: true });
  ingestTelemetry(h.env(), observation({ sequence: 3, observedAt: NOW + 4_000 }), FP1);
  assert.equal(telemetry(admin, 'telemetry.read', { id: 'pc1' }).observedAt, NOW + 4_000);
});

test('new generations start clean and old generations are rejected and never leaked', () => {
  const h = createHarness();
  ingestTelemetry(h.env(), observation(), FP1);
  const admin = h.context('admin');
  telemetry(admin, 'telemetry.permissions', {
    id: 'pc1', generation: 1, version: 0, permissions: PERMISSIONS,
  });
  h.setSequence('pc1', 1, 2);
  ingestTelemetry(h.env(), observation({
    sequence: 2, observedAt: NOW + 1_000, appliedVersion: 1, route: 'relay', error: 'disk-low',
  }), FP1);

  h.install('pc1', 2, 'site-a', FP2, 1);
  const fresh = telemetry(admin, 'telemetry.read', { id: 'pc1' });
  assert.deepEqual(fresh, {
    id: 'pc1',
    generation: 2,
    observedAt: null,
    stale: true,
    disk: null,
    route: null,
    rttMs: null,
    pairing: null,
    auth: null,
    error: null,
    version: 0,
    permissions: null,
    appliedVersion: null,
    history: [],
  });

  expectError(() => ingestTelemetry(h.env(), observation({ sequence: 2 }), FP1), 403, 'forbidden');
  ingestTelemetry(h.env(), observation({ generation: 2, sequence: 1, observedAt: NOW + 2_000 }), FP2);

  const viewer = telemetry(h.context('viewer'), 'telemetry.read', { id: 'pc1' });
  assert.equal(viewer.generation, null);
  assert.equal(viewer.route, 'direct');
  assert.equal(viewer.version, null);
  assert.equal(viewer.permissions, null);
  assert.equal(viewer.appliedVersion, null);
  assert.deepEqual(viewer.history, []);
  assert.equal(viewer.observedAt, NOW + 2_000);

  const viewerBlank = telemetry(h.context('viewer'), 'telemetry.read', { id: 'pc3' });
  assert.equal(viewerBlank.generation, null);
  assert.equal(viewerBlank.observedAt, null);
  assert.equal(viewerBlank.stale, true);
  const blank = telemetry(admin, 'telemetry.read', { id: 'pc3' });
  assert.equal(blank.generation, 1);
  assert.equal(blank.observedAt, null);
  assert.equal(blank.stale, true);
});

test('generation and sequence accept the full safe integer range', () => {
  const h = createHarness();
  const max = Number.MAX_SAFE_INTEGER;
  h.install('pc4', max, 'site-a', FP2, max);
  const result = ingestTelemetry(h.env(), observation({
    id: 'pc4', generation: max, sequence: max, observedAt: NOW,
  }), FP2);
  assert.deepEqual(result, { version: 0, permissions: null });
  const view = telemetry(h.context('admin'), 'telemetry.read', { id: 'pc4' });
  assert.equal(view.generation, max);
  assert.equal(view.observedAt, NOW);
  assert.equal(view.stale, false);
});

test('actions validate scopes and work inside the caller transaction', () => {
  const h = createHarness();
  assert.equal(typeof telemetry, 'function');
  assert.equal(typeof ingestTelemetry, 'function');
  expectError(() => telemetry(h.context('admin'), 'telemetry.other', {}), 404, 'unknown-action');
  expectError(() => telemetry(h.context('admin'), 'telemetry.read', { id: 'pc1', extra: 1 }),
    400, 'invalid-telemetry');
  expectError(() => telemetry(h.context('admin'), 'telemetry.read', {}), 400, 'invalid-telemetry');
  expectError(() => telemetry({ ...h.context('admin'), member: null }, 'telemetry.read', { id: 'pc1' }),
    401, 'unauthenticated');

  h.db.exec('BEGIN IMMEDIATE');
  try {
    ingestTelemetry(h.env(), observation(), FP1);
    telemetry(h.context('admin'), 'telemetry.permissions', {
      id: 'pc1', generation: 1, version: 0, permissions: PERMISSIONS,
    });
    const view = telemetry(h.context('admin'), 'telemetry.read', { id: 'pc1' });
    assert.equal(view.version, 1);
    h.db.exec('COMMIT');
  } catch (error) {
    h.db.exec('ROLLBACK');
    throw error;
  }
  const persisted = telemetry(h.context('admin'), 'telemetry.read', { id: 'pc1' });
  assert.equal(persisted.version, 1);
  assert.equal(persisted.observedAt, NOW);
});
