import { createHash, createPublicKey, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, posix, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { verifyCustomerCatalog } from './customer-release.mjs';

// Public support-site portals (support + customer web client). Static hosting only:
// tickets, consent and downloads are served by other modules; nothing here grants access.

const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  'img-src \'self\' data:', "font-src 'self' data:", "connect-src 'self'",
  "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'", "form-action 'self'",
].join('; ');

const SAFE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,199}$/;
const HTML_LIMIT = 4 * 1024 * 1024;
const KEY_LIMIT = 16 * 1024;
const METADATA_SCRIPT_ID = 'rete-customer-release-metadata';
const METADATA_TYPE = 'application/json';
// Same shape customer-release.mjs accepts: one public PEM block, LF or CRLF, optional final newline.
const PUBLIC_PEM_PATTERN =
  /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/]+={0,2}\r?\n-----END PUBLIC KEY-----\r?\n?$/;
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
  // Pin the trusted release key once at startup; it must live outside the served tree.
  const publicKeyPem = await loadPinnedKey(root);
  const digestCache = new Map();
  const context = { publicKeyPem, digestCache };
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
        await servePage(root, PAGES.get(path), res, downloadRoots, context);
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
        await serveDownload(root, downloadRoots, publicKeyPem, path.slice('/customer/downloads/'.length), res);
        return true;
      }
      if (path.startsWith('/downloads/')) {
        await serveDownload(root, downloadRoots, publicKeyPem, path.slice('/downloads/'.length), res);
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

async function servePage(root, segments, res, downloadRoots, context) {
  let html = await readText(root, segments, HTML_LIMIT);
  if (html === null) {
    fail(res, 404, 'not-found');
    return;
  }
  html = await sanitizeReleaseMetadata(root, html, downloadRoots, context);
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

// Reads the trusted Ed25519 public key once at startup. Relative paths, paths
// inside the public root and unreadable/invalid PEM files yield no trusted key.
async function loadPinnedKey(root) {
  const keyFile = process.env.RETE_CUSTOMER_RELEASE_KEY_FILE;
  if (typeof keyFile !== 'string' || !isAbsolute(keyFile)) return null;
  if (keyFile === root || keyFile.startsWith(root + sep)) return null;
  try {
    const resolved = await realpath(keyFile);
    if (resolved === root || resolved.startsWith(root + sep)) return null;
    const file = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size <= 0 || info.size > KEY_LIMIT) return null;
      const raw = await file.readFile({ encoding: 'utf8' });
      // Reject private keys, extra blocks, or mixed content before parsing anything.
      if (!PUBLIC_PEM_PATTERN.test(raw)) return null;
      const normalized = raw.replace(/\r\n/g, '\n');
      const key = createPublicKey(normalized);
      if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') return null;
      const exported = key.export({ type: 'spki', format: 'pem' }).toString().replace(/\r\n/g, '\n');
      if (normalized !== exported && `${normalized}\n` !== exported) return null;
      return exported;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

function parseAttributes(source) {
  const attrs = new Map();
  const pattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    const name = match[1].toLowerCase();
    if (attrs.has(name)) continue;
    attrs.set(name, match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attrs;
}

// Lightweight dependency-free HTML scanner: finds metadata script tags outside
// comments and inert template/style/textarea/title content, keeping source offsets.
function findTagEnd(html, from) {
  let quote = '';
  for (let i = from; i < html.length; i += 1) {
    const ch = html.charAt(i);
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function findRawClose(html, from, name) {
  const pattern = new RegExp(`</${name}(?=[\\s/>])`, 'gi');
  pattern.lastIndex = from;
  const match = pattern.exec(html);
  if (!match) return null;
  const gt = html.indexOf('>', match.index + match[0].length);
  if (gt === -1) return null;
  return { start: match.index, end: gt + 1 };
}

// Skips inert template content, tracking nesting and comments. Unclosed
// templates hide the rest of the document so embedded scripts are not trusted.
function skipTemplate(html, from) {
  let depth = 1;
  let i = from;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) return html.length;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      if (end === -1) return html.length;
      i = end + 3;
      continue;
    }
    if (/^<\/template(?=[\s/>]|$)/i.test(html.slice(lt, lt + 11))) {
      const gt = html.indexOf('>', lt + 10);
      if (gt === -1) return html.length;
      depth -= 1;
      i = gt + 1;
      if (depth === 0) return i;
      continue;
    }
    const nameMatch = /^<([A-Za-z][A-Za-z0-9:-]*)/.exec(html.slice(lt, lt + 64));
    if (!nameMatch) {
      i = lt + 1;
      continue;
    }
    const name = nameMatch[1].toLowerCase();
    const tagEnd = findTagEnd(html, lt + nameMatch[0].length);
    if (tagEnd === -1) return html.length;
    if (name === 'template' && !/\/\s*$/.test(html.slice(lt, tagEnd))) depth += 1;
    if (name === 'script' || name === 'style' || name === 'textarea' || name === 'title' || name === 'noscript' || name === 'iframe' || name === 'xmp' || name === 'noembed' || name === 'noframes') {
      const close = findRawClose(html, tagEnd + 1, name);
      if (!close) return html.length;
      i = close.end;
      continue;
    }
    i = tagEnd + 1;
  }
  return html.length;
}

export function metadataTags(html) {
  const tags = [];
  const len = html.length;
  let i = 0;
  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      if (end === -1) break; // Unclosed comment: hide the rest from metadata extraction.
      i = end + 3;
      continue;
    }
    const nameMatch = /^<([A-Za-z][A-Za-z0-9:-]*)/.exec(html.slice(lt, lt + 64));
    if (!nameMatch) {
      i = lt + 1;
      continue;
    }
    const name = nameMatch[1].toLowerCase();
    const tagEnd = findTagEnd(html, lt + nameMatch[0].length);
    if (tagEnd === -1) break;
    if (name === 'template') {
      i = skipTemplate(html, tagEnd + 1);
      continue;
    }
    if (name === 'style' || name === 'textarea' || name === 'title' || name === 'noscript' || name === 'iframe' || name === 'xmp' || name === 'noembed' || name === 'noframes') {
      const close = findRawClose(html, tagEnd + 1, name);
      i = close ? close.end : len;
      continue;
    }
    if (name !== 'script') {
      i = tagEnd + 1;
      continue;
    }
    const close = findRawClose(html, tagEnd + 1, 'script');
    if (!close) break; // Unclosed script: conservatively stop.
    const open = html.slice(lt, tagEnd + 1);
    const attrs = parseAttributes(open.slice(nameMatch[0].length, -1));
    if (attrs.get('id') === METADATA_SCRIPT_ID) {
      tags.push({
        start: lt,
        end: close.end,
        open,
        close: html.slice(close.start, close.end),
        attrs,
        body: html.slice(tagEnd + 1, close.start),
      });
    }
    i = close.end;
  }
  return tags;
}

function validMetadataTag(tag) {
  return tag.attrs.get('type') === METADATA_TYPE && !tag.attrs.has('src') && tag.body.trim() !== '';
}

// Strips every embedded metadata script from the HTML.
function removeMetadataTags(html, tags) {
  let out = '';
  let cursor = 0;
  for (const tag of [...tags].sort((a, b) => a.start - b.start)) {
    out += html.slice(cursor, tag.start);
    cursor = tag.end;
  }
  return out + html.slice(cursor);
}

// verifyCustomerCatalog requires the parsed document; the signature is computed
// from its release fields, not from raw text.
function verifyCatalog(parsed, publicKeyPem) {
  return verifyCustomerCatalog(parsed, publicKeyPem);
}

function canonicalDownloadName(url) {
  if (typeof url !== 'string' || !url.startsWith('/downloads/')) return null;
  const name = url.slice('/downloads/'.length);
  return SAFE_NAME.test(name) ? name : null;
}

// Hashes a downloadable artifact opened via openRegular under the download
// roots only. A digest is reused only while the handle's stat identity matches.
async function digestArtifact(root, downloadRoots, digestCache, name) {
  if (!SAFE_NAME.test(name)) return null;
  for (const base of downloadRoots) {
    const opened = await openRegular(root, [...base, name]);
    if (!opened) continue;
    try {
      const info = await opened.file.stat({ bigint: true });
      const key = [...base, name].join('/');
      const cached = digestCache.get(key);
      if (
        cached && cached.dev === info.dev && cached.ino === info.ino &&
        cached.size === info.size && cached.mtimeNs === info.mtimeNs && cached.ctimeNs === info.ctimeNs
      ) {
        return { digest: cached.sha256, size: info.size };
      }
      const digest = (await hashHandle(opened.file)).toString('hex');
      digestCache.set(key, {
        dev: info.dev, ino: info.ino, size: info.size,
        mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, sha256: digest,
      });
      return { digest, size: info.size };
    } catch {
      return null;
    } finally {
      await opened.file.close();
    }
  }
  return null;
}

// Verifies embedded signed customer metadata on a page. Invalid, unsigned,
// duplicated or unverifiable metadata is stripped; releases whose artifact is
// missing or has a wrong digest are filtered out before rendering.
async function sanitizeReleaseMetadata(root, html, downloadRoots, context) {
  const tags = metadataTags(html);
  if (tags.length === 0) return html;
  if (tags.length > 1 || !context.publicKeyPem) return removeMetadataTags(html, tags);
  const tag = tags[0];
  if (!validMetadataTag(tag)) return removeMetadataTags(html, tags);
  let parsed;
  try {
    parsed = JSON.parse(tag.body);
  } catch {
    return removeMetadataTags(html, tags);
  }
  let verified;
  try {
    verified = verifyCatalog(parsed, context.publicKeyPem);
  } catch {
    return removeMetadataTags(html, tags);
  }
  const releases = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.releases : null;
  if (!Array.isArray(releases)) return removeMetadataTags(html, tags);
  const kept = [];
  for (const release of releases) {
    if (!release || typeof release !== 'object' || Array.isArray(release)) continue;
    if (release.role !== 'customer') continue;
    const filename = canonicalDownloadName(release.url);
    if (!filename) continue;
    const entry = verified.get(filename);
    if (!entry || entry.filename !== filename || typeof entry.sha256 !== 'string') continue;
    if (entry.sha256 !== release.sha256) continue;
    const artifact = await digestArtifact(root, downloadRoots, context.digestCache, filename);
    if (!artifact || artifact.digest !== entry.sha256) continue;
    kept.push(release);
  }
  if (kept.length === 0) return removeMetadataTags(html, tags);
  if (kept.length === releases.length) return html;
  const body = JSON.stringify({ ...parsed, releases: kept });
  return `${html.slice(0, tag.start)}${tag.open}${body}${tag.close}${html.slice(tag.end)}`;
}

// Loads the current verified customer catalog from the support page metadata.
async function loadVerifiedCatalog(root, publicKeyPem) {
  if (!publicKeyPem) return null;
  const html = await readText(root, ['support', 'index.html'], HTML_LIMIT);
  if (html === null) return null;
  const tags = metadataTags(html);
  if (tags.length !== 1 || !validMetadataTag(tags[0])) return null;
  let parsed;
  try {
    parsed = JSON.parse(tags[0].body);
  } catch {
    return null;
  }
  try {
    return verifyCatalog(parsed, publicKeyPem);
  } catch {
    return null;
  }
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

async function serveDownload(root, downloadRoots, publicKeyPem, name, res) {
  if (!SAFE_NAME.test(name)) {
    fail(res, 404, 'not-found');
    return;
  }
  // Only customer releases from currently verified signed metadata are servable.
  const catalog = await loadVerifiedCatalog(root, publicKeyPem);
  const entry = catalog?.get(name);
  if (!entry || entry.filename !== name || typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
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
    // Hash the opened handle at download time so swaps after validation fail.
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
