import assert from 'node:assert/strict';
import test from 'node:test';
import { mountOrganizationRecovery, parseOrganizationRecovery } from './organization-recovery.mjs';
import { startServer } from '../server.mjs';

const directory = { resolve() {}, list() { return []; } };
const valid = {
  directory,
  inventory: () => [],
  recoveryAudit: () => true,
  accessToken: () => 'synthetic-token',
};

function config() {
  return {
    origin: 'https://console.localhost:9443',
    reportPort: 9444,
    tls: { cert: '/tmp/cert.pem', key: '/tmp/key.pem', deviceCa: '/tmp/ca.pem' },
    db: '/tmp/rete.sqlite',
    ui: '/tmp/ui',
    oidc: {
      issuer: 'https://idp.localhost:9443', clientId: 'synthetic', clientSecret: 'synthetic-secret',
      ca: '/tmp/ca.pem', requireAdminMfa: true,
    },
    organization: { id: 'org-one', label: 'Organization' },
    sites: [], members: [], devices: [],
  };
}

test('organization recovery is absent by default', () => {
  assert.equal(parseOrganizationRecovery(config(), {}), null);
  assert.equal(parseOrganizationRecovery(config(), { organizationRecovery: undefined }), null);
});

test('organization recovery requires an explicit organization, admin MFA and trusted options', () => {
  const settings = config();
  assert.throws(() => parseOrganizationRecovery(settings, { organizationRecovery: valid, createAuth: () => {} }),
    { status: 400, code: 'invalid-organization-recovery' });
  const withoutMfa = config();
  delete withoutMfa.oidc.requireAdminMfa;
  assert.throws(() => parseOrganizationRecovery(withoutMfa, { organizationRecovery: valid }),
    { status: 400, code: 'organization-admin-mfa-required' });
  const withoutOrg = config();
  withoutOrg.organization.id = 'invalid org';
  assert.throws(() => parseOrganizationRecovery(withoutOrg, { organizationRecovery: valid }),
    { status: 400, code: 'invalid-organization' });
  for (const bad of [null, [], {}, { ...valid, extra: true }, { ...valid, inventory: null },
    { ...valid, directory: { list() {} } }, { ...valid, recoveryAudit: 'no' }, { ...valid, accessToken: ' ' }]) {
    assert.throws(() => parseOrganizationRecovery(config(), { organizationRecovery: bad }), { status: 400 });
  }
  const accessToken = () => Promise.resolve('synthetic-token');
  const parsed = parseOrganizationRecovery(config(), { organizationRecovery: { ...valid, accessToken } });
  assert.equal(parsed.accessToken, accessToken);
});

test('organization recovery rejects a non-empty literal access token string', () => {
  const literal = 'synthetic-token';
  assert.throws(
    () => parseOrganizationRecovery(config(), { organizationRecovery: { ...valid, accessToken: literal } }),
    { status: 400, code: 'invalid-organization-recovery' },
  );
});

test('invalid recovery options fail before server resources are created', async () => {
  let created = 0;
  const createRegistry = () => { created++; return { close() {} }; };
  await assert.rejects(startServer(config(), {
    createRegistry,
    organizationRecovery: { ...valid, recoveryAudit: null },
  }), { code: 'invalid-organization-recovery' });
  assert.equal(created, 0);
});

test('recovery route only claims recovery paths and preserves normal routes', async () => {
  const calls = [];
  const route = async (...args) => { calls.push(['normal', args[2].path]); return 'normal'; };
  assert.equal(mountOrganizationRecovery(null, route), route);
  let handled = false;
  const mounted = mountOrganizationRecovery(async (req, res) => {
    calls.push(['recovery', req.url]);
    return handled;
  }, route);
  const req = { url: '/organization/recovery/request' };
  const res = {};
  assert.equal(await mounted(req, res, { path: '/organization/recovery/request' }), 'normal');
  handled = true;
  assert.equal(await mounted(req, res, { path: '/organization/recovery/request' }), undefined);
  await mounted({ url: '/auth/login' }, res, { path: '/auth/login' });
  assert.deepEqual(calls, [
    ['recovery', '/organization/recovery/request'],
    ['normal', '/organization/recovery/request'],
    ['recovery', '/organization/recovery/request'],
    ['normal', '/auth/login'],
  ]);
});
