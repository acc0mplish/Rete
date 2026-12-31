import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createPublicPortals } from './public-portals.mjs';

const sha256 = data => createHash('sha256').update(data).digest('hex');

let dir;
let base;
let portals;
let server;

const js = 'globalThis.reteSupport = true;\n';
const css = 'body { font-family: sans-serif; }\n';
const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>\n';
const download = 'signed-agent-payload-v1\n';
const unlisted = 'not in the catalog\n';
const tampered = 'bytes that do not match the hash\n';
const downloadHash = sha256(download);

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

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'rete-public-portals-'));
  for (const sub of ['support', 'customer', 'assets', 'downloads']) await mkdir(join(dir, sub));
  await writeFile(join(dir, 'support', 'index.html'), page('Support'));
  await writeFile(join(dir, 'customer', 'index.html'), page('Customer'));
  await writeFile(join(dir, 'assets', 'app-abc123.js'), js);
  await writeFile(join(dir, 'assets', 'app-abc123.css'), css);
  await writeFile(join(dir, 'favicon.svg'), icon);
  await writeFile(join(dir, 'outside.js'), 'export default 1;\n');
  await symlink('app-abc123.js', join(dir, 'assets', 'link.js'));
  await symlink('../outside.js', join(dir, 'assets', 'escape.js'));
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

test('only catalog-listed customer downloads are served as verified attachments', async () => {
  for (const path of ['/customer/downloads/rete-agent.pkg', '/downloads/rete-agent.pkg']) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('content-type'), 'application/octet-stream');
    assert.equal(response.headers.get('content-disposition'), 'attachment; filename="rete-agent.pkg"');
    assert.equal(response.headers.get('content-length'), String(Buffer.byteLength(download)));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('etag'), `"${downloadHash}"`);
    assert.equal(response.headers.get('digest'), `sha-256=${Buffer.from(downloadHash, 'hex').toString('base64')}`);
    assert.ok(!Number.isNaN(Date.parse(response.headers.get('last-modified'))));
    assert.equal(await response.text(), download);
  }

  for (const path of [
    '/customer/downloads/unlisted.bin',
    '/customer/downloads/tampered.bin',
    '/customer/downloads/linked.pkg',
    '/customer/downloads/..%2Fdownloads.json',
    '/customer/downloads/downloads.json',
    '/customer/downloads/rete-agent.pkg/extra',
    '/customer/downloads/',
    '/downloads/unlisted.bin',
  ]) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 404, path);
    await response.arrayBuffer();
  }
});
