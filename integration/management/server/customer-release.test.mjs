import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { releasePayload, verifyCustomerCatalog } from './customer-release.mjs';

const SCHEMA = 'rete.support.customer-releases.v1';
const KEY_ID = 'customer-2026';
const SHA256 = 'a'.repeat(64);
const DOWNLOAD_PREFIX = '/downloads/';

function newSigner() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privateKey,
  };
}

// Ephemeral in-memory keys only; nothing is written to disk.
const signer = newSigner();
const otherSigner = newSigner();

function makeRelease(overrides = {}) {
  return {
    role: 'customer',
    platform: 'windows',
    arch: 'x64',
    channel: 'stable',
    version: '1.2.3',
    url: '/downloads/Rete-1.2.3.exe',
    sha256: SHA256,
    signature: { algorithm: 'ed25519', keyId: KEY_ID, value: '' },
    ...overrides,
  };
}

function signed(release, key = signer) {
  const entry = structuredClone(release);
  const signature = sign(null, releasePayload(entry), key.privateKey).toString('base64');
  entry.signature.value = signature;
  return entry;
}

function catalog(...releases) {
  return { schema: SCHEMA, releases };
}

function verify(releases, publicKeyPem = signer.publicKeyPem) {
  return verifyCustomerCatalog(catalog(...releases), publicKeyPem);
}

function rejects(releases, publicKeyPem = signer.publicKeyPem) {
  assert.throws(() => verify(releases, publicKeyPem));
}

function filenameOf(release) {
  return release.url.slice(DOWNLOAD_PREFIX.length);
}

test('releasePayload serializes the exact signed field array', () => {
  const release = makeRelease();
  const payload = releasePayload(release);
  const expected = JSON.stringify([
    SCHEMA,
    'customer',
    'windows',
    'x64',
    'stable',
    '1.2.3',
    '/downloads/Rete-1.2.3.exe',
    SHA256,
    'ed25519',
    KEY_ID,
  ]);
  assert.ok(Buffer.isBuffer(payload));
  assert.equal(payload.toString('utf8'), expected);
  assert.deepEqual(payload, Buffer.from(expected, 'utf8'));
});

test('releasePayload reflects the entry fields and signature keyId', () => {
  const release = makeRelease({
    platform: 'linux',
    arch: 'arm64',
    channel: 'beta',
    version: '2.0.0-rc.1',
    url: '/downloads/Rete-2.0.0-rc.1.AppImage',
    sha256: 'b'.repeat(64),
    signature: { algorithm: 'ed25519', keyId: 'release-key.2', value: '' },
  });
  assert.equal(
    releasePayload(release).toString('utf8'),
    JSON.stringify([
      SCHEMA,
      'customer',
      'linux',
      'arm64',
      'beta',
      '2.0.0-rc.1',
      '/downloads/Rete-2.0.0-rc.1.AppImage',
      'b'.repeat(64),
      'ed25519',
      'release-key.2',
    ]),
  );
});

test('accepts valid signed customer catalogs for windows, macos and linux', () => {
  const entries = [
    signed(makeRelease({ platform: 'windows', url: '/downloads/Rete-1.2.3.exe' })),
    signed(makeRelease({ platform: 'macos', arch: 'arm64', url: '/downloads/Rete-1.2.3.dmg' })),
    signed(makeRelease({ platform: 'linux', url: '/downloads/Rete-1.2.3.AppImage' })),
  ];
  const files = verify(entries);
  assert.ok(files instanceof Map);
  assert.equal(files.size, entries.length);
  for (const entry of entries) {
    const filename = filenameOf(entry);
    assert.deepEqual(files.get(filename), { filename, sha256: entry.sha256 });
  }
});

test('accepts msi and pkg installers for their platforms', () => {
  const entries = [
    signed(makeRelease({ platform: 'windows', arch: 'arm64', url: '/downloads/Rete-1.2.3.msi' })),
    signed(makeRelease({ platform: 'macos', channel: 'beta', url: '/downloads/Rete-1.2.3.pkg' })),
  ];
  const files = verify(entries);
  assert.equal(files.size, 2);
  for (const entry of entries) {
    const filename = filenameOf(entry);
    assert.deepEqual(files.get(filename), { filename, sha256: entry.sha256 });
  }
});

test('rejects a catalog signed by a different Ed25519 key', () => {
  const entry = signed(makeRelease(), otherSigner);
  rejects([entry]);
});

test('rejects a malformed public key PEM', () => {
  rejects([signed(makeRelease())], '-----BEGIN PUBLIC KEY-----\nnot-a-real-key\n-----END PUBLIC KEY-----\n');
});

const SIGNED_FIELD_TAMPERS = [
  ['role', { role: 'support' }],
  ['platform', { platform: 'macos' }],
  ['arch', { arch: 'arm64' }],
  ['channel', { channel: 'beta' }],
  ['version', { version: '1.2.4' }],
  ['url', { url: '/downloads/Rete-Other-1.2.3.exe' }],
  ['sha256', { sha256: 'b'.repeat(64) }],
  ['signature keyId', null],
];

for (const [field, change] of SIGNED_FIELD_TAMPERS) {
  test(`rejects a tampered signed field: ${field}`, () => {
    const entry = signed(makeRelease());
    if (field === 'signature keyId') entry.signature.keyId = 'customer-2027';
    else Object.assign(entry, change);
    rejects([entry]);
  });
}

test('rejects a tampered signature value', () => {
  const entry = signed(makeRelease());
  const value = entry.signature.value;
  entry.signature.value = `${value[0] === 'A' ? 'B' : 'A'}${value.slice(1)}`;
  rejects([entry]);
});

test('rejects a tampered catalog schema', () => {
  const raw = { schema: `${SCHEMA}.2`, releases: [signed(makeRelease())] };
  assert.throws(() => verifyCustomerCatalog(raw, signer.publicKeyPem));
});

test('rejects correctly signed non-customer releases', () => {
  for (const role of ['agent', 'support', 'admin']) {
    rejects([signed(makeRelease({ role }))]);
  }
});

test('rejects mismatched platform file extensions', () => {
  const cases = [
    { platform: 'windows', url: '/downloads/Rete-1.2.3.dmg' },
    { platform: 'macos', url: '/downloads/Rete-1.2.3.exe' },
    { platform: 'linux', url: '/downloads/Rete-1.2.3.msi' },
    { platform: 'windows', url: '/downloads/Rete-1.2.3.AppImage' },
    { platform: 'macos', url: '/downloads/Rete-1.2.3' },
  ];
  for (const overrides of cases) {
    rejects([signed(makeRelease(overrides))]);
  }
});

test('rejects non-canonical download targets', () => {
  const urls = [
    '/support/Rete-1.2.3.exe',
    '/downloads/sub/Rete-1.2.3.exe',
    '/downloads/../downloads/Rete-1.2.3.exe',
    '/downloads/Rete-1.2.3.exe?download=1',
    'https://example.test/downloads/Rete-1.2.3.exe',
    'downloads/Rete-1.2.3.exe',
  ];
  for (const url of urls) {
    rejects([signed(makeRelease({ url }))]);
  }
});

test('rejects duplicate filenames across different targets', () => {
  const x64 = signed(makeRelease({ arch: 'x64' }));
  const arm64 = signed(makeRelease({ arch: 'arm64' }));
  assert.equal(filenameOf(x64), filenameOf(arm64));
  rejects([x64, arm64]);
  rejects([arm64, x64]);
});

test('rejects duplicate release targets with different filenames', () => {
  const first = signed(makeRelease({ url: '/downloads/Rete-Setup-A.exe' }));
  const second = signed(makeRelease({ url: '/downloads/Rete-Setup-B.exe' }));
  rejects([first, second]);
});

test('rejects missing and malformed signatures', () => {
  const cases = [
    (entry) => { delete entry.signature; },
    (entry) => { entry.signature = null; },
    (entry) => { entry.signature = 'signed'; },
    (entry) => { entry.signature = {}; },
    (entry) => { delete entry.signature.algorithm; },
    (entry) => { entry.signature.algorithm = 'none'; },
    (entry) => { delete entry.signature.keyId; },
    (entry) => { entry.signature.keyId = 'bad key id'; },
    (entry) => { delete entry.signature.value; },
    (entry) => { entry.signature.value = 'not base64!!!'; },
    (entry) => { entry.signature.value = 'AAAA'; },
  ];
  for (const mutate of cases) {
    const entry = signed(makeRelease());
    mutate(entry);
    rejects([entry]);
  }
});

test('rejects malformed catalog documents', () => {
  const entry = signed(makeRelease());
  assert.throws(() => verifyCustomerCatalog('not json', signer.publicKeyPem));
  assert.throws(() => verifyCustomerCatalog('', signer.publicKeyPem));
  assert.throws(() => verifyCustomerCatalog({ releases: [entry] }, signer.publicKeyPem));
  assert.throws(() => verifyCustomerCatalog({ schema: SCHEMA, releases: 'none' }, signer.publicKeyPem));
  assert.throws(() => verifyCustomerCatalog({ schema: SCHEMA, releases: { entry } }, signer.publicKeyPem));
});

test('rejects catalogs with invalid mixed entries instead of returning partial results', () => {
  const good = signed(makeRelease());
  const tampered = signed(makeRelease({ platform: 'macos', url: '/downloads/Rete-1.2.3.dmg' }));
  tampered.sha256 = 'c'.repeat(64);
  const wrongRole = signed(makeRelease({ role: 'admin', url: '/downloads/Rete-Admin.exe' }));
  const wrongTarget = signed(makeRelease({ url: '/support/Rete-1.2.3.exe' }));

  rejects([good, tampered]);
  rejects([tampered, good]);
  rejects([good, wrongRole]);
  rejects([good, wrongTarget]);
  rejects([good, signed(makeRelease({ platform: 'macos', url: '/downloads/Rete-1.2.3.dmg' })), wrongTarget]);
});
