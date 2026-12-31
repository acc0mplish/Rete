// Usage: node scripts/publish-customer-catalog.ts <dist> <trusted-catalog.json>
// Run under Node 26 with --experimental-strip-types.
//
// Local build utility for #154. It reads a catalog produced by the trusted
// signing pipeline and embeds it into an existing dist/support/index.html.
// It does not fetch anything. Before publishing, it checks that customer
// artifacts exist locally, are not symlinks, match SHA-256, and that the
// signed metadata verifies against the Ed25519 public key PEM named by
// RETE_CUSTOMER_RELEASE_KEY_FILE (an absolute path outside the dist folder).

import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
// @ts-ignore The trusted server helper is an untyped .mjs module.
import { verifyCustomerCatalog } from "../../integration/management/server/customer-release.mjs";
// @ts-ignore The trusted server helper is an untyped .mjs module.
import { metadataTags } from "../../integration/management/server/public-portals.mjs";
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

interface ValidatedRelease {
  fileName: string;
  sha256: string;
  digest: string;
}

async function validateCatalog(raw: unknown, downloadsDir: string): Promise<ValidatedRelease[]> {
  const catalog = parseSupportReleaseMetadata(raw, BASE_URL);
  if (!catalog) fail("Trusted catalog is not valid customer release metadata.");
  const rawReleases = (raw as { releases: Array<{ url: string }> }).releases;
  const seen = new Set<string>();
  const seenFiles = new Set<string>();
  for (const [index, release] of catalog.releases.entries()) {
    if (release.role !== "customer") fail(`Release ${index} has non-customer role: ${release.role}`);
    const canonical = `/downloads/${release.fileName}`;
    if (release.href !== canonical || rawReleases[index]?.url !== canonical) {
      fail(`Release ${index} must use the canonical path ${canonical}`);
    }
    if (
      release.fileName === "." ||
      release.fileName === ".." ||
      release.fileName !== path.basename(release.fileName)
    ) {
      fail(`Release ${index} has an unsafe file name: ${release.fileName}`);
    }
    const key = [release.platform, release.arch, release.channel, release.version].join("\u0000");
    if (seen.has(key)) {
      fail(`Duplicate release: ${release.platform}/${release.arch}/${release.channel}/${release.version}`);
    }
    seen.add(key);
    if (seenFiles.has(release.fileName)) {
      fail(`Duplicate release artifact: ${release.fileName}`);
    }
    seenFiles.add(release.fileName);
  }
  // Check local artifacts before signature verification so missing or modified
  // files produce specific, actionable errors.
  const validated: ValidatedRelease[] = [];
  for (const release of catalog.releases) {
    const artifact = path.join(downloadsDir, release.fileName);
    const digest = await sha256OfRealFile(artifact, "Release artifact");
    if (digest !== release.sha256) fail(`SHA-256 mismatch for ${release.fileName}`);
    validated.push({ fileName: release.fileName, sha256: release.sha256, digest });
  }
  return validated;
}

function isInsideDir(dir: string, candidate: string): boolean {
  const relative = path.relative(dir, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

async function readPublicKeyPem(distDir: string): Promise<string> {
  const keyPath = process.env.RETE_CUSTOMER_RELEASE_KEY_FILE;
  if (!keyPath) {
    fail("RETE_CUSTOMER_RELEASE_KEY_FILE must name the absolute path of the customer release public key PEM.");
  }
  if (!path.isAbsolute(keyPath)) {
    fail("RETE_CUSTOMER_RELEASE_KEY_FILE must be an absolute path.");
  }
  const realDist = await realpath(distDir);
  if (isInsideDir(realDist, path.resolve(keyPath))) {
    fail("Customer release public key must be outside the distribution directory.");
  }
  await requireRealFile(keyPath, "Customer release public key");
  const handle = await open(keyPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  let pem: string;
  try {
    const info = await handle.stat();
    if (!info.isFile()) fail(`Customer release public key must be a regular file: ${keyPath}`);
    if (info.size === 0) fail(`Customer release public key is empty: ${keyPath}`);
    if (info.size > 64 * 1024) fail(`Customer release public key is too large: ${keyPath}`);
    pem = await handle.readFile({ encoding: "utf8" });
  } finally {
    await handle.close();
  }
  if (isInsideDir(realDist, await realpath(keyPath))) {
    fail("Customer release public key must be outside the distribution directory.");
  }
  if (!pem.includes("-----BEGIN PUBLIC KEY-----") || pem.includes("PRIVATE KEY")) {
    fail("Customer release public key must be a PEM public key.");
  }
  return pem;
}

async function verifyTrustedCatalog(
  raw: unknown,
  releases: ValidatedRelease[],
  distDir: string,
): Promise<void> {
  const pem = await readPublicKeyPem(distDir);
  let verified: unknown;
  try {
    verified = verifyCustomerCatalog(raw, pem);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    fail(`Customer release metadata failed trust verification: ${detail}`);
  }
  const entries = verified as { get?: unknown; size?: unknown } | null;
  if (!entries || typeof entries.get !== "function" || typeof entries.size !== "number") {
    fail("Customer release verifier returned an unexpected result.");
  }
  if (entries.size !== releases.length) {
    fail("Verified customer release metadata does not match the catalog entries.");
  }
  const lookup = entries.get as (key: string) => { filename?: unknown; sha256?: unknown } | undefined;
  for (const release of releases) {
    const entry = lookup.call(verified, release.fileName);
    if (
      !entry ||
      entry.filename !== release.fileName ||
      entry.sha256 !== release.sha256 ||
      entry.sha256 !== release.digest
    ) {
      fail(`Verified customer release metadata does not match artifact ${release.fileName}.`);
    }
  }
}

interface MetadataTag {
  attrs: Map<string, string>;
  body: string;
}

function mergeMetadata(html: string, raw: unknown): string {
  const headClose = html.indexOf("</head>");
  if (headClose === -1) fail("dist/support/index.html has no </head>.");

  // Shared scanner ignores comments and inert template/style/textarea/title content.
  const existingTags = metadataTags(html) as MetadataTag[];
  if (existingTags.length > 1) fail("Multiple existing customer release metadata scripts found.");

  if (existingTags.length === 1) {
    const existing = existingTags[0];
    if (
      existing.attrs.get("type") !== "application/json" ||
      existing.attrs.has("src")
    ) {
      fail("Conflicting existing customer release metadata script.");
    }
    let previous: unknown;
    try {
      previous = JSON.parse(existing.body);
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
  const merged = `${html.slice(0, headClose)}${script}${html.slice(headClose)}`;
  // The inserted tag must be the single visible metadata script (not commented out or inert).
  if ((metadataTags(merged) as MetadataTag[]).length !== 1) {
    fail("Inserted customer release metadata script is not effective in the support page.");
  }
  return merged;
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
  const releases = await validateCatalog(raw, downloadsDir);
  await verifyTrustedCatalog(raw, releases, distDir);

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
