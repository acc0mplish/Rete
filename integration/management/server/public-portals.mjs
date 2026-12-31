import { createHash, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, posix, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

// Public support-site portals (support + customer web client). Static hosting only:
// tickets, consent and downloads are served by other modules; nothing here grants access.

const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  'img-src \'self\' data:', "font-src 'self' data:", "connect-src 'self'",
  "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'", "form-action 'self'",
].join('; ');

const SAFE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,199}$/;
const HTML_LIMIT = 4 * 1024 * 1024;
const CATALOG_LIMIT = 1024 * 1024;
const ASSET_MIME = new Map([
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
  ['.wasm', 'application/wasm'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.xml', 'application/xml'],
  ['.webmanifest', 'application/manifest+json'],
]);
const ASSET_ROOTS = [['assets'], ['support', 'assets'], ['customer', 'assets']];
const DOWNLOAD_ROOTS = [['customer', 'downloads'], ['downloads']];
const CATALOG_FILES = [['downloads.json'], ['customer', 'downloads.json'], ['catalog.json'], ['downloads', 'catalog.json']];
const ICON_FALLBACKS = [['icon.svg'], ['favicon.svg'], ['support', 'icon.svg'], ['customer', 'icon.svg']];
const PAGES = new Map([
  ['/support/', ['support', 'index.html']],
  ['/customer/', ['customer', 'index.html']],
]);

export async function createPublicPortals(dir) {
  if (typeof dir !== 'string' || !isAbsolute(dir)) throw new Error('invalid-public-directory');
  const root = await realpath(dir);
  if (!(await stat(root)).isDirectory()) throw new Error('invalid-public-directory');

  const assetRoots = [];
  for (const segments of ASSET_ROOTS) {
    if (await isRealDirectory(root, segments)) assetRoots.push(segments);
  }
  const downloadRoots = [];
  for (const segments of DOWNLOAD_ROOTS) {
    if (await isRealDirectory(root, segments)) downloadRoots.push(segments);
  }
  const catalog = await loadCatalog(root);
  const icon = await findIcon(root);

  return async function publicPortals(req, res, rawPath) {
    if (req?.method !== 'GET' || typeof rawPath !== 'string') return false;
    if (!rawPath.startsWith('/') || rawPath.startsWith('//') || rawPath.includes('#')) return false;
    const queryIndex = rawPath.indexOf('?');
    const path = queryIndex === -1 ? rawPath : rawPath.slice(0, queryIndex);
    const query = queryIndex === -1 ? '' : rawPath.slice(queryIndex);
    try {
      if (path === '/support' || path === '/customer') {
        redirect(res, `${path}/${query}`);
        return true;
      }
      if (PAGES.has(path)) {
        await servePage(root, PAGES.get(path), res);
        return true;
      }
      if (path === '/support-icon.svg' || path === '/icon.svg') {
        await serveIcon(root, icon, res);
        return true;
      }
      if (path.startsWith('/support-assets/')) {
        const name = path.slice('/support-assets/'.length);
        if (!validAssetName(name)) {
          fail(res, 404, 'not-found');
          return true;
        }
        for (const base of assetRoots) {
          if (await serveAsset(root, base, name, res)) return true;
        }
        fail(res, 404, 'not-found');
        return true;
      }
      if (path.startsWith('/customer/downloads/')) {
        await serveDownload(root, downloadRoots, catalog, path.slice('/customer/downloads/'.length), res);
        return true;
      }
      if (path.startsWith('/downloads/')) {
        await serveDownload(root, downloadRoots, catalog, path.slice('/downloads/'.length), res);
        return true;
      }
      return false;
    } catch {
      if (!res.headersSent) fail(res, 404, 'not-found');
      else if (!res.destroyed) res.destroy();
      return true;
    }
  };
}

function validAssetName(name) {
  return SAFE_NAME.test(name) && ASSET_MIME.has(extname(name).toLowerCase());
}

function isIconLink(tag) {
  const rel = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
  const value = rel && (rel[1] ?? rel[2] ?? rel[3]);
  if (!value) return false;
  return value.toLowerCase().trim().split(/\s+/).some(token => token === 'icon' || token.endsWith('-icon'));
}

function iconHref(html) {
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    if (!isIconLink(tag)) continue;
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    if (href) return href[1] ?? href[2] ?? href[3];
  }
  return null;
}

function hrefSegments(page, href) {
  if (typeof href !== 'string' || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(href) || href.startsWith('//')) return null;
  const pathOnly = href.split(/[?#]/, 1)[0];
  if (!pathOnly) return null;
  const resolved = pathOnly.startsWith('/') ? posix.normalize(pathOnly) : posix.normalize(`/${page}/${pathOnly}`);
  if (resolved === '/' || resolved === '/..' || resolved.startsWith('/../')) return null;
  const segments = resolved.slice(1).split('/');
  return segments.every(segment => SAFE_NAME.test(segment)) ? segments : null;
}

function rewriteAssetUrl(url) {
  const match = /^(?:\.\.?\/|\/)?assets\/([^/?#]+)([?#].*)?$/.exec(url);
  if (!match || !validAssetName(match[1])) return null;
  return `/support-assets/${match[1]}${match[2] ?? ''}`;
}

function rewriteTag(tag) {
  let result = tag;
  if (/^<link\b/i.test(tag) && isIconLink(tag)) {
    result = result.replace(/(\bhref\s*=\s*)(["'])([^"']*)\2/i, (_, prefix, quote) => `${prefix}${quote}/support-icon.svg${quote}`);
  }
  return result.replace(/(\b(?:src|href)\s*=\s*)(["'])([^"']*)\2/gi, (match, prefix, quote, url) => {
    const next = rewriteAssetUrl(url);
    return next === null ? match : `${prefix}${quote}${next}${quote}`;
  });
}

function rewriteHtml(html) {
  // Script bodies are opaque text: only HTML tags/attributes are rewritten, never inline scripts.
  const scripts = [];
  let out = html.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script\s*>)/gi, (_, openTag, body, closeTag) => {
    scripts.push(`${rewriteTag(openTag)}${body}${closeTag}`);
    return `\u0000RETE_SCRIPT_${scripts.length - 1}\u0000`;
  });
  out = out.replace(/<[a-zA-Z][^>]*>/g, tag => rewriteTag(tag));
  return out.replace(/\u0000RETE_SCRIPT_(\d+)\u0000/g, (_, index) => scripts[Number(index)]);
}

function baseHeaders(type, length) {
  return {
    'Content-Type': type,
    'Content-Length': length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
}

function fail(res, status, error) {
  const body = JSON.stringify({ error });
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function redirect(res, location) {
  res.writeHead(308, { Location: location, 'Cache-Control': 'no-store', 'Content-Length': 0 });
  res.end();
}

async function isRealDirectory(root, segments) {
  const candidate = join(root, ...segments);
  try {
    if ((await realpath(candidate)) !== candidate) return false;
    return (await lstat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

// Opens a regular file that lives under root with no symlink anywhere in its path.
async function openRegular(root, segments) {
  if (!segments.length || !segments.every(segment => SAFE_NAME.test(segment))) return null;
  const candidate = join(root, ...segments);
  if (!candidate.startsWith(root + sep)) return null;
  let entry;
  try {
    entry = await lstat(candidate);
  } catch {
    return null;
  }
  if (!entry.isFile()) return null;
  let resolved;
  try {
    resolved = await realpath(candidate);
  } catch {
    return null;
  }
  if (resolved !== candidate) return null;
  let file;
  try {
    file = await open(candidate, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) {
      await file.close();
      return null;
    }
    return { file, info };
  } catch {
    await file.close();
    return null;
  }
}

async function readText(root, segments, limit) {
  const opened = await openRegular(root, segments);
  if (!opened) return null;
  try {
    if (opened.info.size > limit) return null;
    return await opened.file.readFile({ encoding: 'utf8' });
  } catch {
    return null;
  } finally {
    await opened.file.close();
  }
}

async function hasRegularFile(root, segments) {
  const opened = await openRegular(root, segments);
  if (!opened) return false;
  await opened.file.close();
  return true;
}

async function streamTo(res, file, headers) {
  res.writeHead(200, headers);
  await pipeline(file.createReadStream({ autoClose: false }), res);
}

async function servePage(root, segments, res) {
  const html = await readText(root, segments, HTML_LIMIT);
  if (html === null) {
    fail(res, 404, 'not-found');
    return;
  }
  const body = Buffer.from(rewriteHtml(html), 'utf8');
  res.writeHead(200, { ...baseHeaders('text/html; charset=utf-8', body.length), 'Content-Security-Policy': CSP });
  res.end(body);
}

async function serveIcon(root, icon, res) {
  if (!icon) {
    fail(res, 404, 'not-found');
    return;
  }
  const opened = await openRegular(root, icon);
  if (!opened) {
    fail(res, 404, 'not-found');
    return;
  }
  try {
    const ext = extname(icon.at(-1)).toLowerCase();
    const type = ASSET_MIME.get(ext)?.startsWith('image/') ? ASSET_MIME.get(ext) : 'image/svg+xml';
    await streamTo(res, opened.file, baseHeaders(type, opened.info.size));
  } finally {
    await opened.file.close();
  }
}

async function serveAsset(root, base, name, res) {
  const opened = await openRegular(root, [...base, name]);
  if (!opened) return false;
  try {
    const type = ASSET_MIME.get(extname(name).toLowerCase());
    if (!type) {
      fail(res, 404, 'not-found');
      return true;
    }
    await streamTo(res, opened.file, baseHeaders(type, opened.info.size));
    return true;
  } finally {
    await opened.file.close();
  }
}

async function loadCatalog(root) {
  const entries = new Map();
  for (const segments of CATALOG_FILES) {
    const text = await readText(root, segments, CATALOG_LIMIT);
    if (text === null) continue;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return entries;
    }
    const list = Array.isArray(data) ? data : data?.downloads ?? data?.files;
    if (!Array.isArray(list)) return entries;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const filename = item.filename ?? item.name;
      const sha = item.sha256 ?? item.hash;
      if (typeof filename !== 'string' || !SAFE_NAME.test(filename)) continue;
      if (typeof sha !== 'string' || !/^[0-9a-fA-F]{64}$/.test(sha)) continue;
      if (entries.has(filename)) continue;
      const entry = { filename, sha256: sha.toLowerCase() };
      if (Number.isSafeInteger(item.size) && item.size >= 0) entry.size = item.size;
      entries.set(filename, entry);
    }
    break;
  }
  return entries;
}

async function findIcon(root) {
  for (const page of ['support', 'customer']) {
    const html = await readText(root, [page, 'index.html'], HTML_LIMIT);
    if (html === null) continue;
    const href = iconHref(html);
    if (!href) continue;
    const segments = hrefSegments(page, href);
    if (segments && await hasRegularFile(root, segments)) return segments;
  }
  for (const segments of ICON_FALLBACKS) {
    if (await hasRegularFile(root, segments)) return segments;
  }
  return null;
}

async function hashHandle(file) {
  const hash = createHash('sha256');
  const stream = file.createReadStream({ autoClose: false, start: 0 });
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest();
}

async function serveDownload(root, downloadRoots, catalog, name, res) {
  const entry = SAFE_NAME.test(name) ? catalog.get(name) : undefined;
  if (!entry) {
    fail(res, 404, 'not-found');
    return;
  }
  let opened = null;
  for (const base of downloadRoots) {
    opened = await openRegular(root, [...base, name]);
    if (opened) break;
  }
  if (!opened) {
    fail(res, 404, 'not-found');
    return;
  }
  try {
    if (entry.size !== undefined && opened.info.size !== entry.size) {
      fail(res, 404, 'not-found');
      return;
    }
    const digest = await hashHandle(opened.file);
    const expected = Buffer.from(entry.sha256, 'hex');
    if (digest.length !== expected.length || !timingSafeEqual(digest, expected)) {
      fail(res, 404, 'not-found');
      return;
    }
    const sha256 = digest.toString('hex');
    await streamTo(res, opened.file, {
      ...baseHeaders('application/octet-stream', opened.info.size),
      'Content-Disposition': `attachment; filename="${entry.filename}"`,
      'Last-Modified': opened.info.mtime.toUTCString(),
      ETag: `"${sha256}"`,
      Digest: `sha-256=${digest.toString('base64')}`,
    });
  } finally {
    await opened.file.close();
  }
}
