import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { releasePayload } from './customer-release.mjs';
import { createPublicPortals } from './public-portals.mjs';

const sha256 = data => createHash('sha256').update(data).digest('hex');

const METADATA_ID = 'rete-customer-release-metadata';
const RELEASE_SCHEMA = 'rete.support.customer-releases.v1';
const RELEASE_KEY_ID = 'test-customer-release-key';
const RELEASE_FILE = 'rete-customer.pkg';
const CUSTOMER_RELEASE_URL = `/downloads/${RELEASE_FILE}`;
const ZERO_SIGNATURE = Buffer.alloc(64).toString('base64');

let dir;
let keyDir;
let keyPair;
let publicKeyFile;
let previousKeyFile;
let base;
let portals;
let server;

const js = 'globalThis.reteSupport = true;\n';
const css = 'body { font-family: sans-serif; }\n';
const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>\n';
const download = 'signed-agent-payload-v1\n';
const customerDownload = 'signed-customer-release-payload-v1\n';
const unlisted = 'not in the catalog\n';
const tampered = 'bytes that do not match the hash\n';
const downloadHash = sha256(download);
const customerHash = sha256(customerDownload);

function page(title) {
  return `<!doctype html>
<html><head>
<meta charset="utf-8">
<title>${title}</title>
<link rel="icon" type="image/svg+xml" href="../favicon.svg">
<link rel="stylesheet" crossorigin href="../assets/app-abc123.css">
<style>.inline { color: green; }</style>
</head><body>
<h1>${title}</h1>
<a href="../assets/app-abc123.js?download=1">asset</a>
<a href="https://example.test/external">external</a>
<script type="module" crossorigin src="../assets/app-abc123.js"></script>
<script>const literal = 'keep ../assets/not-rewritten.js inline';</script>
</body></html>
`;
}

function metadataPage(title, catalog) {
  const json = JSON.stringify(catalog);
  return page(title).replace(
    '</body>',
    `<script id="${METADATA_ID}" type="application/json">${json}</script>\n</body>`,
  );
}

function buildRelease({ signature = {}, ...fields } = {}) {
  return {
    role: 'customer',
    platform: 'macos',
    arch: 'arm64',
    channel: 'beta',
    version: '2.0.0-beta.1',
    url: CUSTOMER_RELEASE_URL,
    sha256: customerHash,
    ...fields,
    signature: { algorithm: 'ed25519', keyId: RELEASE_KEY_ID, value: ZERO_SIGNATURE, ...signature },
  };
}

function signRelease(release, privateKey = keyPair.privateKey) {
  const value = sign(null, releasePayload(release), privateKey).toString('base64');
  return { ...release, signature: { ...release.signature, value } };
}

function signedCatalog(...releases) {
  return { schema: RELEASE_SCHEMA, releases };
}

async function assertNotFound(fixtureBase, paths, label = '') {
  for (const path of paths) {
    const response = await fetch(`${fixtureBase}${path}`);
    assert.equal(response.status, 404, `${label}${path}`);
    assert.equal(response.headers.get('content-disposition'), null, `${label}${path}`);
    await response.arrayBuffer();
  }
}

async function withPortalFixture(options, run) {
  const {
    supportHtml = page('Support'),
    customerHtml = page('Customer'),
    catalog,
    downloads = {},
    symlinks = {},
    keyFile = publicKeyFile,
  } = options;
  const savedKey = process.env.RETE_CUSTOMER_RELEASE_KEY_FILE;
  if (keyFile === null) delete process.env.RETE_CUSTOMER_RELEASE_KEY_FILE;
  else process.env.RETE_CUSTOMER_RELEASE_KEY_FILE = keyFile;
  let root;
  let fixtureServer;
  try {
    root = await mkdtemp(join(tmpdir(), 'rete-public-portals-case-'));
    for (const sub of ['support', 'customer', 'downloads']) await mkdir(join(root, sub));
    await writeFile(join(root, 'support', 'index.html'), supportHtml);
    await writeFile(join(root, 'customer', 'index.html'), customerHtml);
    if (catalog !== undefined) await writeFile(join(root, 'downloads.json'), JSON.stringify(catalog));
    for (const [name, data] of Object.entries(downloads)) {
      await writeFile(join(root, 'downloads', name), data);
    }
    for (const [link, target] of Object.entries(symlinks)) {
      await symlink(target, join(root, 'downloads', link));
    }
    const instance = await createPublicPortals(root);
    fixtureServer = createServer(async (req, res) => {
      if (await instance(req, res, req.url)) return;
      res.writeHead(501, { 'Content-Type': 'text/plain' });
      res.end('not handled by public portals');
    });
    await new Promise(resolve => fixtureServer.listen(0, '127.0.0.1', resolve));
    const fixtureBase = `http://127.0.0.1:${fixtureServer.address().port}`;
    await run(fixtureBase);
  } finally {
    if (fixtureServer) await new Promise(resolve => fixtureServer.close(resolve));
    if (root) await rm(root, { recursive: true, force: true });
    if (savedKey === undefined) delete process.env.RETE_CUSTOMER_RELEASE_KEY_FILE;
    else process.env.RETE_CUSTOMER_RELEASE_KEY_FILE = savedKey;
  }
}

before(async () => {
  previousKeyFile = process.env.RETE_CUSTOMER_RELEASE_KEY_FILE;
  keyPair = generateKeyPairSync('ed25519');
  keyDir = await mkdtemp(join(tmpdir(), 'rete-customer-release-key-'));
  publicKeyFile = join(keyDir, 'release-public-key.pem');
  await writeFile(publicKeyFile, keyPair.publicKey.export({ type: 'spki', format: 'pem' }));
  process.env.RETE_CUSTOMER_RELEASE_KEY_FILE = publicKeyFile;

  const signedMetadata = signedCatalog(signRelease(buildRelease()));

  dir = await mkdtemp(join(tmpdir(), 'rete-public-portals-'));
  for (const sub of ['support', 'customer', 'assets', 'downloads']) await mkdir(join(dir, sub));
  await writeFile(join(dir, 'support', 'index.html'), metadataPage('Support', signedMetadata));
  await writeFile(join(dir, 'customer', 'index.html'), metadataPage('Customer', signedMetadata));
  await writeFile(join(dir, 'assets', 'app-abc123.js'), js);
  await writeFile(join(dir, 'assets', 'app-abc123.css'), css);
  await writeFile(join(dir, 'favicon.svg'), icon);
  await writeFile(join(dir, 'outside.js'), 'export default 1;\n');
  await symlink('app-abc123.js', join(dir, 'assets', 'link.js'));
  await symlink('../outside.js', join(dir, 'assets', 'escape.js'));
  await writeFile(join(dir, 'downloads', RELEASE_FILE), customerDownload);
  await writeFile(join(dir, 'downloads', 'rete-agent.pkg'), download);
  await writeFile(join(dir, 'downloads', 'unlisted.bin'), unlisted);
  await writeFile(join(dir, 'downloads', 'tampered.bin'), tampered);
  await symlink('rete-agent.pkg', join(dir, 'downloads', 'linked.pkg'));
  await writeFile(join(dir, 'downloads.json'), JSON.stringify({
    downloads: [
      { filename: 'rete-agent.pkg', sha256: downloadHash, size: Buffer.byteLength(download) },
      { filename: 'tampered.bin', sha256: '0'.repeat(64) },
      { filename: 'linked.pkg', sha256: downloadHash },
    ],
  }));
  portals = await createPublicPortals(dir);
  server = createServer(async (req, res) => {
    if (await portals(req, res, req.url)) return;
    res.writeHead(501, { 'Content-Type': 'text/plain' });
    res.end('not handled by public portals');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
  await rm(keyDir, { recursive: true, force: true });
  if (previousKeyFile === undefined) delete process.env.RETE_CUSTOMER_RELEASE_KEY_FILE;
  else process.env.RETE_CUSTOMER_RELEASE_KEY_FILE = previousKeyFile;
});

test('other routes and methods are not handled', async () => {
  const req = { method: 'GET' };
  for (const path of [
    '/', '/assets/app-abc123.js', '/support/extra', '/supportx', '/support-assets',
    '/customer/downloads', '/api/support/ticket', '/api/support/capabilities', '/support/#top',
    '/favicon.svg', '/Icon.svg', '/icon.svg/', '/icon.svg/extra', '/support-icon.svg/extra',
  ]) {
    assert.equal(await portals(req, {}, path), false, path);
  }
  assert.equal(await portals({ method: 'POST' }, {}, '/support/'), false);
  assert.equal(await portals({ method: 'POST' }, {}, '/customer/downloads/rete-agent.pkg'), false);
  assert.equal(await portals({ method: 'HEAD' }, {}, '/support/'), false);
});

test('createPublicPortals requires an existing absolute directory', async () => {
  await assert.rejects(createPublicPortals('relative/portal-build'), /invalid-public-directory/);
  await assert.rejects(createPublicPortals(join(dir, 'missing')), { code: 'ENOENT' });
});

test('slashless portal routes redirect to the trailing-slash pages', async () => {
  for (const portal of ['support', 'customer']) {
    const response = await fetch(`${base}/${portal}`, { redirect: 'manual' });
    assert.equal(response.status, 308);
    assert.equal(response.headers.get('location'), `/${portal}/`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    await response.arrayBuffer();
  }
});

test('portal pages rewrite only local asset and icon URLs with strict CSP', async () => {
  for (const portal of ['Support', 'Customer']) {
    const response = await fetch(`${base}/${portal.toLowerCase()}/`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    const csp = response.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self'/);
    assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
    assert.match(csp, /style-src 'self' 'unsafe-inline'/);
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /object-src 'none'/);
    const html = await response.text();
    assert.ok(html.includes(`<title>${portal}</title>`));
    assert.ok(html.includes('src="/support-assets/app-abc123.js"'));
    assert.ok(html.includes('href="/support-assets/app-abc123.css"'));
    assert.ok(html.includes('href="/support-assets/app-abc123.js?download=1"'));
    assert.ok(html.includes('href="/support-icon.svg"'));
    assert.ok(html.includes('href="https://example.test/external"'));
    assert.ok(html.includes('<style>.inline { color: green; }</style>'));
    // Inline script text is opaque and left untouched; its src attribute is rewritten.
    assert.ok(html.includes(`const literal = 'keep ../assets/not-rewritten.js inline';`));
    assert.ok(html.includes('<script>const literal'));
    assert.ok(!html.includes('href="../assets/'));
    assert.ok(!html.includes('src="../assets/'));
    assert.ok(!html.includes('href="../favicon.svg"'));
  }
});

test('flat build assets and icon are served from support routes without symlinks', async () => {
  const asset = await fetch(`${base}/support-assets/app-abc123.js`);
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(asset.headers.get('cache-control'), 'no-store');
  assert.equal(asset.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await asset.text(), js);

  const style = await fetch(`${base}/support-assets/app-abc123.css?v=1`);
  assert.equal(style.status, 200);
  assert.equal(style.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.equal(await style.text(), css);

  const svg = await fetch(`${base}/support-icon.svg`);
  assert.equal(svg.status, 200);
  assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
  assert.equal(await svg.text(), icon);

  const iconAlias = await fetch(`${base}/icon.svg`);
  assert.equal(iconAlias.status, 200);
  assert.equal(iconAlias.headers.get('content-type'), svg.headers.get('content-type'));
  assert.equal(iconAlias.headers.get('cache-control'), 'no-store');
  assert.equal(iconAlias.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await iconAlias.arrayBuffer()), Buffer.from(icon));

  for (const path of [
    '/support-assets/missing.js',
    '/support-assets/..%2Foutside.js',
    '/support-assets/link.js',
    '/support-assets/escape.js',
    '/support-assets/',
  ]) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    await response.arrayBuffer();
  }
});

test('signed customer releases are served as verified attachments', async () => {
  const pageResponse = await fetch(`${base}/customer/`);
  assert.equal(pageResponse.status, 200);
  const html = await pageResponse.text();
  assert.ok(html.includes(`<script id="${METADATA_ID}" type="application/json">`));

  for (const path of [`/customer/downloads/${RELEASE_FILE}`, `/downloads/${RELEASE_FILE}`]) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('content-type'), 'application/octet-stream');
    assert.equal(response.headers.get('content-disposition'), `attachment; filename="${RELEASE_FILE}"`);
    assert.equal(response.headers.get('content-length'), String(Buffer.byteLength(customerDownload)));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('etag'), `"${customerHash}"`);
    assert.equal(response.headers.get('digest'), `sha-256=${Buffer.from(customerHash, 'hex').toString('base64')}`);
    assert.ok(!Number.isNaN(Date.parse(response.headers.get('last-modified'))));
    assert.equal(await response.text(), customerDownload);
  }
});

test('only signed catalog entries are downloadable; unsigned legacy entries are not', async () => {
  await assertNotFound(base, [
    '/customer/downloads/rete-agent.pkg',
    '/downloads/rete-agent.pkg',
    '/customer/downloads/unlisted.bin',
    '/downloads/unlisted.bin',
    '/customer/downloads/tampered.bin',
    '/customer/downloads/linked.pkg',
    `/customer/downloads/${RELEASE_FILE}/extra`,
    '/customer/downloads/..%2Fdownloads.json',
    '/customer/downloads/downloads.json',
    '/customer/downloads/',
  ]);
});

test('unsigned legacy agent catalog is not a fallback download source', async () => {
  await withPortalFixture({
    catalog: {
      downloads: [
        { filename: 'rete-agent.pkg', sha256: downloadHash, size: Buffer.byteLength(download) },
      ],
    },
    downloads: { 'rete-agent.pkg': download },
  }, async fixtureBase => {
    await assertNotFound(fixtureBase, [
      '/customer/downloads/rete-agent.pkg',
      '/downloads/rete-agent.pkg',
    ], 'legacy fallback: ');
  });
});

test('signed releases that are missing, tampered or symlinked are not served', async () => {
  const validBytes = 'expected signed release bytes\n';
  const releases = [
    signRelease(buildRelease({ url: '/downloads/missing.pkg', sha256: sha256('missing signed release bytes\n') })),
    signRelease(buildRelease({ url: '/downloads/tampered.pkg', sha256: sha256(validBytes) })),
    signRelease(buildRelease({ url: '/downloads/linked.pkg', sha256: sha256(validBytes) })),
  ];
  const catalog = signedCatalog(...releases);
  await withPortalFixture({
    supportHtml: metadataPage('Support', catalog),
    customerHtml: metadataPage('Customer', catalog),
    downloads: { 'valid.pkg': validBytes, 'tampered.pkg': tampered },
    symlinks: { 'linked.pkg': 'valid.pkg' },
  }, async fixtureBase => {
    await assertNotFound(fixtureBase, [
      '/customer/downloads/missing.pkg',
      '/downloads/missing.pkg',
      '/customer/downloads/tampered.pkg',
      '/downloads/tampered.pkg',
      '/customer/downloads/linked.pkg',
      '/downloads/linked.pkg',
      '/customer/downloads/unlisted.bin',
    ]);
  });
});

test('releases with mismatched or forged signatures are not downloadable', async () => {
  const otherKey = generateKeyPairSync('ed25519');
  const signed = signRelease(buildRelease());
  const cases = [
    ['signed by an untrusted key', signRelease(buildRelease(), otherKey.privateKey)],
    ['forged signature', buildRelease()],
    ['tampered release metadata', { ...signed, version: '2.0.0-beta.2' }],
  ];
  for (const [label, release] of cases) {
    const catalog = signedCatalog(release);
    await withPortalFixture({
      supportHtml: metadataPage('Support', catalog),
      customerHtml: metadataPage('Customer', catalog),
      downloads: { [RELEASE_FILE]: customerDownload },
    }, async fixtureBase => {
      await assertNotFound(fixtureBase, [
        `/customer/downloads/${RELEASE_FILE}`,
        `/downloads/${RELEASE_FILE}`,
      ], `${label}: `);
    });
  }
});

test('releases for non-customer roles are not downloadable', async () => {
  for (const role of ['agent', 'support', 'admin']) {
    const filename = `${role}-release.pkg`;
    const content = `${role} release payload\n`;
    const catalog = signedCatalog(signRelease(buildRelease({
      role,
      url: `/downloads/${filename}`,
      sha256: sha256(content),
    })));
    await withPortalFixture({
      supportHtml: metadataPage('Support', catalog),
      customerHtml: metadataPage('Customer', catalog),
      downloads: { [filename]: content },
    }, async fixtureBase => {
      await assertNotFound(fixtureBase, [
        `/customer/downloads/${filename}`,
        `/downloads/${filename}`,
      ], `${role}: `);
    });
  }
});

test('non-canonical release URLs and duplicate releases are rejected', async () => {
  const signed = signRelease(buildRelease());
  const cases = [
    ['relative alias url', [signRelease(buildRelease({ url: `/customer/downloads/${RELEASE_FILE}` }))]],
    ['absolute url', [signRelease(buildRelease({ url: `https://example.test/downloads/${RELEASE_FILE}` }))]],
    ['duplicate release', [signed, signed]],
  ];
  for (const [label, releases] of cases) {
    const catalog = signedCatalog(...releases);
    await withPortalFixture({
      supportHtml: metadataPage('Support', catalog),
      customerHtml: metadataPage('Customer', catalog),
      downloads: { [RELEASE_FILE]: customerDownload },
    }, async fixtureBase => {
      await assertNotFound(fixtureBase, [
        `/customer/downloads/${RELEASE_FILE}`,
        `/downloads/${RELEASE_FILE}`,
      ], `${label}: `);
    });
  }
});

test('signed downloads are unavailable without the trusted public key', async () => {
  const catalog = signedCatalog(signRelease(buildRelease()));
  for (const [label, keyFile] of [
    ['unset key file', null],
    ['missing key file', join(keyDir, 'missing-release-key.pem')],
  ]) {
    await withPortalFixture({
      supportHtml: metadataPage('Support', catalog),
      customerHtml: metadataPage('Customer', catalog),
      downloads: { [RELEASE_FILE]: customerDownload },
      keyFile,
    }, async fixtureBase => {
      await assertNotFound(fixtureBase, [
        `/customer/downloads/${RELEASE_FILE}`,
        `/downloads/${RELEASE_FILE}`,
      ], `${label}: `);
    });
  }
});
