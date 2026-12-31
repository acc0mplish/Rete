import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { readConfig, validateConfig } from './server/config.mjs';

const secret = 'synthetic-import-secret';
const foreignId = 'synthetic-foreign-organization';
const privateKey = 'synthetic-private-extension-key';
const privateValue = 'synthetic-private-extension-value';
const organizationId = '조직-테스트';
const expectedEndpoints = {
  browserPort: 9443,
  browserHost: 'console.localhost:9443',
  reportHost: '127.0.0.1:9444',
};

function fixture(dir) {
  const issuer = 'https://localhost:9445';
  return {
    origin: 'https://console.localhost:9443',
    reportPort: 9444,
    tls: { cert: join(dir, 'server.pem'), key: join(dir, 'server.key'), deviceCa: join(dir, 'ca.pem') },
    db: join(dir, 'fleet.sqlite'),
    ui: join(dir, 'ui'),
    organization: { id: organizationId, label: '테스트 조직' },
    oidc: { issuer, ca: join(dir, 'ca.pem'), clientId: 'console', clientSecret: secret },
    sites: [{ id: 's1', label: '서울' }],
    members: [{ issuer, subject: 'subject', id: 'm1', label: '구성원', role: 'viewer', sites: ['s1'] }],
    devices: [{ id: 'pc1', name: '장치', site: 's1', fingerprint: 'a'.repeat(64), generation: 1 }],
  };
}

async function privateDirectory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rete-organization-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o700);
  return dir;
}

async function importConfig(dir, contents) {
  const path = join(dir, 'config.json');
  await writeFile(path, contents, { flag: 'wx', mode: 0o600 });
  return readConfig(path);
}

function assertSanitized(dir) {
  return error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /^Invalid configuration(?:: [^\r\n]+)?$/);
    const diagnostic = inspect(error, { depth: null, showHidden: true });
    for (const value of [secret, foreignId, privateKey, privateValue, organizationId, dir]) {
      assert.ok(!diagnostic.includes(value), 'configuration error exposes fixture data');
    }
    return true;
  };
}

test('imports a single organization with optional affiliations absent', async t => {
  const dir = await privateDirectory(t);
  const config = fixture(dir);
  assert.deepEqual(validateConfig(config), expectedEndpoints);
  assert.deepEqual(await importConfig(dir, JSON.stringify(config)), config);
});

test('preserves Korean values, matching affiliations and extensions with sibling key homonyms', async t => {
  const dir = await privateDirectory(t);
  const config = fixture(dir);
  config.organizationId = organizationId;
  for (const collection of ['sites', 'members', 'devices']) {
    config[collection][0].organizationId = organizationId;
  }
  config.extension = {
    label: '설정',
    entries: [{ id: '첫째', label: '서울' }, { id: '둘째', label: '부산' }],
  };
  config.organization.extension = { label: '조직 설정' };
  assert.deepEqual(validateConfig(config), expectedEndpoints);
  assert.deepEqual(await importConfig(dir, JSON.stringify(config)), config);
});

const invalidFiles = [
  ['duplicate root organization key', config =>
    `{"organization":{"id":"${foreignId}","label":"${privateValue}"},${JSON.stringify(config).slice(1)}`],
  ['escaped duplicate organization ID key', config =>
    JSON.stringify(config).replace('"organization":{"id":',
      `"organization":{"\\u0069d":"${foreignId}","id":`)],
  ['duplicate key within one nested extension object', config =>
    `{"extension":{"entries":[{"${privateKey}":"${privateValue}","${privateKey}":"second"}]},${JSON.stringify(config).slice(1)}`],
  ['invalid UTF-8 in an otherwise valid string', config => {
    config.extension = privateValue;
    const [before, after] = JSON.stringify(config).split(privateValue);
    return Buffer.concat([Buffer.from(before), Buffer.from([0xc3, 0x28]), Buffer.from(after)]);
  }],
  ['leading UTF-8 BOM', config => Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(JSON.stringify(config)),
  ])],
];

for (const [name, encode] of invalidFiles) {
  test(`readConfig rejects ${name} with a sanitized error`, async t => {
    const dir = await privateDirectory(t);
    const contents = encode(fixture(dir));
    await assert.rejects(importConfig(dir, contents), assertSanitized(dir));
  });
}

const secondOrganizations = [{ id: foreignId, label: privateValue }];
const invalidScopes = [
  ['an organizations collection at root', config => { config.organizations = secondOrganizations; }],
  ['an organizations collection under organization', config => {
    config.organization.organizations = secondOrganizations;
  }],
  ['a conflicting root organizationId', config => { config.organizationId = foreignId; }],
  ...['sites', 'members', 'devices'].map(collection => [
    `a conflicting ${collection} organizationId`,
    config => { config[collection][0].organizationId = foreignId; },
  ]),
];

for (const [name, mutate] of invalidScopes) {
  test(`validateConfig rejects ${name} with a sanitized error`, () => {
    const dir = tmpdir();
    const config = fixture(dir);
    mutate(config);
    assert.throws(() => validateConfig(config), assertSanitized(dir));
  });

  test(`readConfig rejects ${name} with a sanitized error`, async t => {
    const dir = await privateDirectory(t);
    const config = fixture(dir);
    mutate(config);
    await assert.rejects(importConfig(dir, JSON.stringify(config)), assertSanitized(dir));
  });
}
