// Usage: node scripts/publish-customer-catalog.ts <dist> <trusted-catalog.json>
// Run under Node 26 with --experimental-strip-types.
//
// Local build utility for #154. It reads a catalog produced by the trusted
// signing pipeline and embeds it into an existing dist/support/index.html.
// It does not fetch anything and does not verify signatures; it only checks
// that customer artifacts exist locally, are not symlinks, and match SHA-256.

import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  RELEASE_METADATA_SCRIPT_ID,
  parseSupportReleaseMetadata,
} from "../src/support/releaseMetadata.ts";

const BASE_URL = "https://release.invalid";
const USAGE = "Usage: node scripts/publish-customer-catalog.ts <dist> <trusted-catalog.json>";

function fail(message: string): never {
  throw new Error(message);
}

async function requireRealDirectory(dir: string, label: string): Promise<void> {
  const info = await lstat(dir).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) {
    fail(`${label} must be a real, non-symlink directory: ${dir}`);
  }
}

async function requireRealFile(file: string, label: string): Promise<void> {
  const info = await lstat(file).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isFile()) {
    fail(`${label} must be a regular, non-symlink file: ${file}`);
  }
}

async function sha256OfRealFile(file: string, label: string): Promise<string> {
  await requireRealFile(file, label);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) fail(`${label} must be a regular file: ${file}`);
    if (info.size === 0) fail(`${label} is empty: ${file}`);
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
    }
    if (total === 0) fail(`${label} is empty: ${file}`);
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

async function readRealTextFile(file: string, label: string): Promise<{ text: string; mode: number }> {
  await requireRealFile(file, label);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) fail(`${label} must be a regular file: ${file}`);
    return { text: await handle.readFile({ encoding: "utf8" }), mode: info.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

async function validateCatalog(raw: unknown, downloadsDir: string): Promise<void> {
  const catalog = parseSupportReleaseMetadata(raw, BASE_URL);
  if (!catalog) fail("Trusted catalog is not valid customer release metadata.");
  const rawReleases = (raw as { releases: Array<{ url: string }> }).releases;
  const seen = new Set<string>();
  for (const [index, release] of catalog.releases.entries()) {
    if (release.role !== "customer") fail(`Release ${index} has non-customer role: ${release.role}`);
    const canonical = `/downloads/${release.fileName}`;
    if (release.href !== canonical || rawReleases[index]?.url !== canonical) {
      fail(`Release ${index} must use the canonical path ${canonical}`);
    }
    const key = [release.platform, release.arch, release.channel, release.version].join("\u0000");
    if (seen.has(key)) {
      fail(`Duplicate release: ${release.platform}/${release.arch}/${release.channel}/${release.version}`);
    }
    seen.add(key);
  }
  for (const release of catalog.releases) {
    const artifact = path.join(downloadsDir, release.fileName);
    const digest = await sha256OfRealFile(artifact, "Release artifact");
    if (digest !== release.sha256) fail(`SHA-256 mismatch for ${release.fileName}`);
  }
}

function attributeValue(attrs: string, name: string): string | null {
  const pattern = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>]+))`,
    "i",
  );
  const match = pattern.exec(attrs);
  return match ? (match[1] ?? match[2] ?? match[3] ?? null) : null;
}

function mergeMetadata(html: string, raw: unknown): string {
  const headClose = html.indexOf("</head>");
  if (headClose === -1) fail("dist/support/index.html has no </head>.");

  const opening = /<script\b([^>]*)>/gi;
  const closing = /<\/script\s*>/i;
  let existing: { attrs: string; text: string } | null = null;
  let match: RegExpExecArray | null;
  while ((match = opening.exec(html)) !== null) {
    const attrs = match[1] ?? "";
    const id = attributeValue(attrs, "id");
    const contentStart = opening.lastIndex;
    const close = closing.exec(html.slice(contentStart));
    if (!close) {
      if (id === RELEASE_METADATA_SCRIPT_ID) fail("Existing customer release metadata script is malformed.");
      continue;
    }
    opening.lastIndex = contentStart + close.index + close[0].length;
    if (id !== RELEASE_METADATA_SCRIPT_ID) continue;
    if (existing) fail("Multiple existing customer release metadata scripts found.");
    existing = { attrs, text: html.slice(contentStart, contentStart + close.index) };
  }

  if (existing) {
    if (
      attributeValue(existing.attrs, "type") !== "application/json" ||
      attributeValue(existing.attrs, "src") !== null
    ) {
      fail("Conflicting existing customer release metadata script.");
    }
    let previous: unknown;
    try {
      previous = JSON.parse(existing.text);
    } catch {
      fail("Conflicting existing customer release metadata: invalid JSON.");
    }
    if (!isDeepStrictEqual(previous, raw)) fail("Conflicting existing customer release metadata.");
    return html;
  }

  const serialized = JSON.stringify(raw);
  if (typeof serialized !== "string") fail("Trusted catalog cannot be serialized.");
  const json = serialized.replace(/</g, "\\u003c");
  const script = `<script id="${RELEASE_METADATA_SCRIPT_ID}" type="application/json">${json}</script>`;
  return `${html.slice(0, headClose)}${script}${html.slice(headClose)}`;
}

async function atomicWrite(file: string, dir: string, content: string, mode: number): Promise<void> {
  const temp = path.join(dir, `.index.html.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  let needsCleanup = false;
  try {
    const handle = await open(temp, "wx", mode);
    needsCleanup = true;
    try {
      await handle.writeFile(content, { encoding: "utf8" });
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
    needsCleanup = false;
  } finally {
    if (needsCleanup) await unlink(temp).catch(() => {});
  }
}

async function publish(distArg: string, catalogArg: string): Promise<void> {
  const distDir = path.resolve(distArg);
  await requireRealDirectory(distDir, "Distribution directory");
  const downloadsDir = path.join(distDir, "downloads");
  const supportDir = path.join(distDir, "support");
  await requireRealDirectory(downloadsDir, "Downloads directory");
  await requireRealDirectory(supportDir, "Support directory");

  const source = await readFile(catalogArg, "utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    fail(`Trusted catalog is not valid JSON: ${catalogArg}`);
  }
  await validateCatalog(raw, downloadsDir);

  const indexFile = path.join(supportDir, "index.html");
  const page = await readRealTextFile(indexFile, "Support page");
  const html = mergeMetadata(page.text, raw);
  if (html === page.text) {
    console.log("Customer release metadata already up to date.");
    return;
  }
  await atomicWrite(indexFile, supportDir, html, page.mode);
  console.log(`Published customer release metadata: ${indexFile}`);
}

const [distArg, catalogArg, extraArg] = process.argv.slice(2);
if (!distArg || !catalogArg || extraArg !== undefined) {
  console.error(USAGE);
  process.exitCode = 1;
} else {
  try {
    await publish(distArg, catalogArg);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
