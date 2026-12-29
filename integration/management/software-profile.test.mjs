import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { auditQueryRouteFor } from './server/audit-queries.mjs';
import { browserQueryRouteFor, createSoftwareReader, softwarePreviewSession } from './server/software-preview.mjs';

const path = '/api/management/software-list';
const origin = 'https://console.localhost';
const member = { id: 'm1', issuer: 'fixture-issuer', subject: 'u1' };
const login = 'a'.repeat(32);
const session = {
  principal: { id: member.id, role: 'admin' },
  permissions: { clients: true, organization: true },
  organization: { id: 'a' },
  scopeRevision: 'current-scope',
};

function dependencies() {
  return {
    syntheticSoftwarePreview: true,
    softwarePreviewProfile: {
      mode: 'synthetic', organizationId: 'a', policy: 'allow', moduleDecision: 'Allow',
      reportingEnabled: true, inventoryConsent: true, consentRevision: 1,
      allowedProducts: new Set(['fixture-editor']),
    },
  };
}

function request(beforeBody) {
  const req = Readable.from((function* () {
    beforeBody?.();
    yield Buffer.from('{}');
  })());
  req.method = 'POST';
  req.url = path;
  req.headers = { cookie: 'session=fixture', 'content-type': 'application/json' };
  req.headersDistinct = {
    cookie: [req.headers.cookie], 'content-type': ['application/json'], origin: [origin],
    'x-rete-session-revision': [login], 'x-rete-scope-revision': [session.scopeRevision],
  };
  return req;
}

async function query(reader, current = session, beforeBody) {
  const auth = { member: () => member, sessionRevision: () => login };
  const registry = { me: () => current };
  let status;
  let body;
  const res = { setHeader() {}, writeHead(value) { status = value; }, end(value) { body = JSON.parse(value); } };
  await browserQueryRouteFor(path)(auth, registry, origin, request(beforeBody), res, path, reader);
  return { status, body };
}

test('missing runtime or any synthetic reporting prerequisite keeps capability and routes off', async () => {
  const complete = dependencies();
  const disabled = [{}, { syntheticSoftwarePreview: true }, { ...complete, syntheticSoftwarePreview: 'true' }];
  for (const [key, value] of Object.entries({
    mode: 'trusted', organizationId: '', policy: 'deny', moduleDecision: 'Deny',
    reportingEnabled: false, inventoryConsent: 'true', consentRevision: 0, allowedProducts: new Set(),
  })) {
    disabled.push({ ...complete, softwarePreviewProfile: { ...complete.softwarePreviewProfile, [key]: value } });
  }
  for (const input of disabled) {
    const reader = createSoftwareReader(input);
    assert.equal(reader, null);
    assert.equal(softwarePreviewSession(reader, request(), member, session, login), session);
    assert.deepEqual(await query(reader), { status: 404, body: { code: 'not-found' } });
  }
});

test('only current entitled organization gets capability, never a policy or report envelope', async () => {
  const reader = createSoftwareReader(dependencies());
  assert.deepEqual(softwarePreviewSession(reader, request(), member, session, login),
    { ...session, softwarePreviewSupported: true });
  assert.equal((await query(reader)).status, 200);
  for (const denied of [
    { ...session, organization: { id: 'b' } },
    { ...session, permissions: { ...session.permissions, clients: false } },
    { ...session, permissions: { ...session.permissions, organization: false } },
    { ...session, principal: { ...session.principal, role: 'viewer' } },
  ]) {
    assert.equal(softwarePreviewSession(reader, request(), member, denied, login), denied);
    await assert.rejects(query(reader, denied), { status: 403, code: 'forbidden' });
  }
  for (const endpoint of ['audit-preview', 'audit-export', 'clients', 'software-report']) {
    const url = '/api/management/' + endpoint;
    assert.equal(browserQueryRouteFor(url), auditQueryRouteFor(url));
  }
});

test('consent and scope changes invalidate in-flight reads', async () => {
  for (const update of [
    profile => { profile.inventoryConsent = false; },
    profile => { profile.consentRevision++; },
    profile => { profile.organizationId = 'b'; },
    profile => { profile.allowedProducts.clear(); },
  ]) {
    const input = dependencies();
    const reader = createSoftwareReader(input);
    await assert.rejects(query(reader, session, () => update(input.softwarePreviewProfile)),
      { status: 403, code: 'forbidden' });
    assert.equal(softwarePreviewSession(reader, request(), member, session, login), session);
  }
});
