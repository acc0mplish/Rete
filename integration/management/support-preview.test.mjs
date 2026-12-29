import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createRegistry } from './registry.mjs';
import { createSyntheticSupportPreview } from './registry/support-preview.mjs';

test('registry opt-in scopes synthetic rows and fences exact stop targets', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const organization = { id: 'fixture-org', label: 'Fixture' };
  const admin = { id: 'admin', issuer: 'fixture', subject: 'admin', role: 'admin', label: 'Admin', sites: ['east'] };
  const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer' };
  const config = {
    organization, sites: ['east', 'west'].map(id => ({ id, label: id })),
    members: [admin, viewer], devices: [], db: ':memory:',
  };
  const sessions = [
    ['direct', 'east', 'direct', 'admin'], ['relay', 'east', 'relay', 'admin'],
    ['unassigned', 'east', 'relay', 'other'], ['excluded', 'west', 'relay', 'admin'],
  ].map(([id, siteId, transport, operatorId]) => ({
    id, siteId, transport, operatorId, hostId: 'host', userId: 'user',
    grant: { id: 'grant', expiresAt: 9000, operations: ['assist'] },
  }));
  const options = { db, organizationId: organization.id, generation: 1, sessions, now: () => 1000 };
  const { preview, store } = createSyntheticSupportPreview(options);
  const disabled = createRegistry(config);
  t.after(() => disabled.close());
  assert.equal(disabled.supportPreview, undefined);
  assert.equal(disabled.me(admin).supportPreviewSupported, undefined);

  let current = preview;
  const registry = createRegistry(config, {
    resolveSupportPreview: id => id === organization.id ? current : undefined,
  });
  t.after(() => registry.close());
  const access = registry.supportPreview(admin);
  assert.equal(registry.me(admin).supportPreviewSupported, true);
  assert.equal(registry.me(viewer).supportPreviewSupported, undefined);
  assert.equal(registry.supportPreview(viewer), undefined);
  const [direct, relay, unassigned, ...extra] = preview.list(access);
  assert.deepEqual([direct, relay, unassigned].map(row => [row.id, row.transport, row.canStop]),
    [['direct', 'direct', true], ['relay', 'relay', true], ['unassigned', 'relay', false]]);
  assert.deepEqual(extra, []);
  assert.throws(() => preview.stop(access, { id: 'excluded', revision: relay.revision }), { code: 'not-found' });
  assert.throws(() => preview.stop(access, unassigned), { code: 'not-found' });
  assert.throws(() => preview.stop(access, { id: direct.id, revision: relay.revision }), { code: 'stale-support' });
  assert.equal(preview.stop(access, relay)[1].state, 'pending');
  assert.equal(preview.stop(access, relay)[0].state, 'active');
  const operator = { ...access, generation: 1, organizationId: organization.id, kind: 'operator' };
  assert.equal(store.canReconnect(operator, relay.id), false);

  current = createSyntheticSupportPreview({ ...options, generation: 2 }).preview;
  assert.throws(() => current.stop(registry.supportPreview(admin), relay), { code: 'stale-support' });
  assert.throws(() => preview.stop(access, relay), { code: 'stale-organization' });
  assert.equal(current.list(access)[1].state, 'active');
  current = undefined;
  assert.equal(registry.me(admin).supportPreviewSupported, undefined);
});
