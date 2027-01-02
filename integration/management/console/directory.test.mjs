import test from 'node:test';
import assert from 'node:assert/strict';
import { RequestError } from '../server/http.mjs';
import { directory } from './directory.mjs';
import { dispatch } from './dispatch.mjs';

const ENV_KEY = 'RETE_CONSOLE_ORGANIZATIONS';

function withEnv(value, run) {
  const previous = process.env[ENV_KEY];
  if (value === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = value;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = previous;
  }
}

function isRequestError(status, code) {
  return error => error instanceof RequestError && error.status === status && error.code === code;
}

function organization(overrides = {}) {
  return {
    id: 'acme',
    label: 'Acme',
    origin: 'https://console.localhost:8444',
    members: ['alice'],
    ...overrides,
  };
}

function makeContext(overrides = {}) {
  const audits = [];
  const config = {
    origin: 'https://console.localhost:8443',
    oidc: { issuer: 'https://idp.example' },
    members: [
      { id: 'alice', issuer: 'https://idp.example', subject: 'sub-alice' },
      { id: 'bob', issuer: 'https://idp.example', subject: 'sub-bob' },
    ],
  };
  return {
    audits,
    ctx: {
      member: { id: 'alice', issuer: 'https://idp.example', subject: 'sub-alice' },
      session: { scopeRevision: 'rev-1' },
      config,
      audit: (...args) => audits.push(args),
      ...overrides,
    },
  };
}

test('missing or empty environment lists no organizations', () => {
  for (const raw of [undefined, '', '   ']) {
    withEnv(raw, () => {
      const { ctx } = makeContext();
      assert.deepEqual(directory(ctx, 'directory.list', {}), { items: [] });
      assert.throws(() => directory(ctx, 'directory.select', { id: 'acme' }),
        isRequestError(404, 'not-found'));
    });
  }
});

test('unauthenticated callers are rejected before configuration', () => {
  withEnv('{not json', () => {
    const { ctx } = makeContext({ member: null });
    assert.throws(() => directory(ctx, 'directory.list', {}),
      isRequestError(401, 'unauthenticated'));
    assert.throws(() => directory(ctx, 'directory.select', { id: 'acme' }),
      isRequestError(401, 'unauthenticated'));
  });
});

test('list returns only allowed organizations without hidden fields', () => {
  const organizations = [
    organization(),
    organization({ id: 'beta', label: 'Beta', origin: 'https://console.localhost:8445', members: ['bob'] }),
    organization({ id: 'gamma', label: 'Gamma', origin: 'https://console.localhost:8446', members: ['alice', 'bob'] }),
  ];
  withEnv(JSON.stringify(organizations), () => {
    const { ctx } = makeContext();
    const result = directory(ctx, 'directory.list', {});
    assert.deepEqual(result, {
      items: [
        { id: 'acme', label: 'Acme', origin: 'https://console.localhost:8444' },
        { id: 'gamma', label: 'Gamma', origin: 'https://console.localhost:8446' },
      ],
    });
    for (const item of result.items) {
      assert.deepEqual(Object.keys(item).sort(), ['id', 'label', 'origin']);
    }
  });
});

test('select returns the organization and audits with safe strings', () => {
  withEnv(JSON.stringify([organization({ members: ['alice', 'bob'] })]), () => {
    const { ctx, audits } = makeContext();
    const result = directory(ctx, 'directory.select', { id: 'acme' });
    assert.deepEqual(result, { id: 'acme', label: 'Acme', origin: 'https://console.localhost:8444' });
    assert.deepEqual(Object.keys(result).sort(), ['id', 'label', 'origin']);
    assert.equal(audits.length, 1);
    assert.deepEqual(audits[0], ['directory.select', 'acme', 'Selected console organization']);
    for (const value of audits[0]) assert.equal(typeof value, 'string');
  });
});

test('select rechecks fresh environment rights and does not audit denials', () => {
  withEnv(JSON.stringify([organization()]), () => {
    const { ctx, audits } = makeContext();
    assert.equal(directory(ctx, 'directory.select', { id: 'acme' }).id, 'acme');
    process.env[ENV_KEY] = JSON.stringify([organization({ members: ['bob'] })]);
    assert.throws(() => directory(ctx, 'directory.select', { id: 'acme' }),
      isRequestError(404, 'not-found'));
    assert.deepEqual(directory(ctx, 'directory.list', {}), { items: [] });
    process.env[ENV_KEY] = '[]';
    assert.throws(() => directory(ctx, 'directory.select', { id: 'acme' }),
      isRequestError(404, 'not-found'));
    assert.equal(audits.length, 1);
  });
});

test('allowlist entries require a configured member with matching issuer and subject', () => {
  withEnv(JSON.stringify([
    organization({ members: ['ghost'] }),
    organization({ id: 'beta', label: 'Beta', origin: 'https://console.localhost:8445', members: ['bob'] }),
  ]), () => {
    const ghost = makeContext({ member: { id: 'ghost', issuer: 'https://idp.example', subject: 'sub-ghost' } });
    assert.deepEqual(directory(ghost.ctx, 'directory.list', {}), { items: [] });
    assert.throws(() => directory(ghost.ctx, 'directory.select', { id: 'acme' }),
      isRequestError(404, 'not-found'));

    const wrongIssuer = makeContext({ member: { id: 'alice', issuer: 'https://other.example', subject: 'sub-alice' } });
    assert.deepEqual(directory(wrongIssuer.ctx, 'directory.list', {}), { items: [] });

    const wrongSubject = makeContext({ member: { id: 'alice', issuer: 'https://idp.example', subject: 'sub-other' } });
    assert.deepEqual(directory(wrongSubject.ctx, 'directory.list', {}), { items: [] });

    const bob = makeContext({ member: { id: 'bob', issuer: 'https://idp.example', subject: 'sub-bob' } });
    assert.deepEqual(directory(bob.ctx, 'directory.list', {}), {
      items: [{ id: 'beta', label: 'Beta', origin: 'https://console.localhost:8445' }],
    });
  });
});

test('payloads are validated exactly', () => {
  withEnv(JSON.stringify([organization()]), () => {
    const { ctx } = makeContext();
    for (const payload of [undefined, null, [], { extra: true }, { id: 'acme' }]) {
      assert.throws(() => directory(ctx, 'directory.list', payload),
        isRequestError(400, 'invalid-payload'));
    }
    for (const payload of [undefined, null, [], {}, { id: '' }, { id: 'acme', extra: true },
      { id: 42 }, { id: 'bad id' }, { id: 'x'.repeat(65) }]) {
      assert.throws(() => directory(ctx, 'directory.select', payload),
        isRequestError(400, 'invalid-payload'));
    }
    assert.throws(() => directory(ctx, 'directory.unknown', {}),
      isRequestError(404, 'not-found'));
  });
});

test('invalid configuration throws RequestError', () => {
  const invalidValues = [
    '{bad json',
    '{}',
    'null',
    JSON.stringify(Array.from({ length: 33 }, (_, index) => organization({
      id: `org-${index}`,
      origin: `https://console.localhost:${9000 + index}`,
    }))),
    JSON.stringify([organization(), organization()]),
    JSON.stringify([organization(), organization({ id: 'beta', origin: 'https://console.localhost:8443' })]),
    JSON.stringify([organization({ extra: true })]),
    JSON.stringify([{ id: 'acme', label: 'Acme', origin: 'https://console.localhost:8444' }]),
    JSON.stringify([organization({ id: '' })]),
    JSON.stringify([organization({ id: 'has space' })]),
    JSON.stringify([organization({ id: 'x'.repeat(65) })]),
    JSON.stringify([organization({ label: '' })]),
    JSON.stringify([organization({ label: '   ' })]),
    JSON.stringify([organization({ label: 'x'.repeat(129) })]),
    JSON.stringify([organization({ label: 'bad\nlabel' })]),
    JSON.stringify([organization({ members: [] })]),
    JSON.stringify([organization({ members: 'alice' })]),
    JSON.stringify([organization({ members: [''] })]),
    JSON.stringify([organization({ members: ['bad id'] })]),
    JSON.stringify([organization({ origin: 'http://console.localhost:8444' })]),
    JSON.stringify([organization({ origin: 'https://console.localhost' })]),
    JSON.stringify([organization({ origin: 'https://console.localhost:8444/' })]),
    JSON.stringify([organization({ origin: 'https://console.localhost:8444/path' })]),
    JSON.stringify([organization({ origin: 'https://user:pass@console.localhost:8444' })]),
    JSON.stringify([organization({ origin: 'https://console.localhost:8444#frag' })]),
    JSON.stringify([organization({ origin: 'https://console.localhost:8444?query=1' })]),
    JSON.stringify([organization({ origin: 'https://other.localhost:8444' })]),
    JSON.stringify([organization({ origin: 'https://console.localhost:8443' })]),
    JSON.stringify([organization({ origin: 'https://console.localhost:0' })]),
  ];
  for (const raw of invalidValues) {
    withEnv(raw, () => {
      const { ctx } = makeContext();
      assert.throws(() => directory(ctx, 'directory.list', {}),
        isRequestError(500, 'invalid-config'), `expected invalid config for ${raw}`);
    });
  }
});

test('duplicate allowlist members are allowed', () => {
  withEnv(JSON.stringify([organization({ members: ['alice', 'alice'] })]), () => {
    const { ctx } = makeContext();
    assert.deepEqual(directory(ctx, 'directory.list', {}), {
      items: [{ id: 'acme', label: 'Acme', origin: 'https://console.localhost:8444' }],
    });
  });
});

test('dispatch mounts the directory domain', () => {
  withEnv(JSON.stringify([organization()]), () => {
    const { ctx } = makeContext();
    assert.deepEqual(dispatch(ctx, 'directory.list', {}), {
      items: [{ id: 'acme', label: 'Acme', origin: 'https://console.localhost:8444' }],
    });
    assert.throws(() => dispatch(ctx, 'directory.missing', {}),
      isRequestError(404, 'not-found'));
  });
});
