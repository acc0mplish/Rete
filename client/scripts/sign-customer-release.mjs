// Signs one customer release artifact and emits a verified metadata catalog.
// The Ed25519 PKCS8 private key is read only from stdin; output is JSON only.

import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename, isAbsolute, resolve, sep } from "node:path";
import {
  releasePayload,
  verifyCustomerCatalog,
} from "../../integration/management/server/customer-release.mjs";

const SCHEMA = "rete.support.customer-releases.v1";
const PLATFORMS = new Set(["windows", "macos", "linux"]);
const ARCHES = new Set(["x64", "arm64"]);
const CHANNELS = new Set(["stable", "beta"]);
const VERSION_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const KEY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FILE_NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,199}$/;
const PRIVATE_PEM_RE =
  /^-----BEGIN PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PRIVATE KEY-----\r?\n?$/;
const PUBLIC_PEM_RE =
  /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/;
const MAX_KEY_BYTES = 64 * 1024;
const MAX_STDIN_BYTES = 64 * 1024;
const READ_CHUNK_BYTES = 256 * 1024;
const FAILURE_MESSAGE = "sign-customer-release: failed\n";

function fail() {
  throw new Error("failed");
}

function hasDistSegment(filePath) {
  return resolve(filePath)
    .split(sep)
    .some((segment) => segment.toLowerCase() === "dist");
}

function validatePublicKeyPath(publicKeyArg) {
  const resolvedKey = resolve(publicKeyArg);
  if (hasDistSegment(resolvedKey)) fail();
  const envKeyFile = process.env.RETE_CUSTOMER_RELEASE_KEY_FILE;
  if (envKeyFile === undefined) return;
  if (envKeyFile.length === 0 || envKeyFile.includes("\0") || !isAbsolute(envKeyFile)) fail();
  if (resolve(envKeyFile) !== resolvedKey || hasDistSegment(envKeyFile)) fail();
}

async function openRegularFile(filePath) {
  const initial = await lstat(filePath);
  if (initial.isSymbolicLink() || !initial.isFile() || initial.size === 0) fail();
  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const handle = await open(filePath, flags);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size === 0) fail();
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

async function readSmallRegularFile(filePath, maxBytes) {
  const handle = await openRegularFile(filePath);
  try {
    const stats = await handle.stat();
    if (stats.size === 0 || stats.size > maxBytes) fail();
    const data = await handle.readFile();
    if (data.length === 0 || data.length > maxBytes) fail();
    return data.toString("utf8");
  } finally {
    await handle.close();
  }
}

async function hashHandle(handle) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let total = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    hash.update(buffer.subarray(0, bytesRead));
  }
  if (total === 0) fail();
  return hash.digest("hex");
}

async function readStdin() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_STDIN_BYTES) fail();
    chunks.push(buffer);
  }
  if (total === 0) fail();
  return Buffer.concat(chunks, total).toString("utf8");
}

function loadEd25519PrivateKey(pem) {
  if (!PRIVATE_PEM_RE.test(pem)) fail();
  const key = createPrivateKey({ key: pem, format: "pem", type: "pkcs8" });
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519") fail();
  return key;
}

function loadEd25519PublicKeyPem(rawPem) {
  const pem = rawPem.trim();
  if (!PUBLIC_PEM_RE.test(pem)) fail();
  const key = createPublicKey({ key: pem, format: "pem", type: "spki" });
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") fail();
  return pem;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 7) fail();
  const [artifactArg, platform, arch, channel, version, keyId, publicKeyArg] = args;
  if (!artifactArg || !publicKeyArg) fail();
  if (artifactArg.includes("\0") || publicKeyArg.includes("\0")) fail();
  if (!PLATFORMS.has(platform) || !ARCHES.has(arch) || !CHANNELS.has(channel)) fail();
  if (!VERSION_RE.test(version) || !KEY_ID_RE.test(keyId)) fail();

  validatePublicKeyPath(publicKeyArg);
  const fileName = basename(artifactArg);
  if (!FILE_NAME_RE.test(fileName)) fail();

  const publicKeyPem = loadEd25519PublicKeyPem(
    await readSmallRegularFile(publicKeyArg, MAX_KEY_BYTES),
  );

  const artifactHandle = await openRegularFile(artifactArg);
  let sha256;
  try {
    sha256 = await hashHandle(artifactHandle);
  } finally {
    await artifactHandle.close();
  }

  const privatePem = (await readStdin()).trim();
  const privateKey = loadEd25519PrivateKey(privatePem);

  const release = {
    role: "customer",
    platform,
    arch,
    channel,
    version,
    url: `/downloads/${fileName}`,
    sha256,
    signature: {
      algorithm: "ed25519",
      keyId,
      value: "",
    },
  };
  release.signature.value = sign(null, releasePayload(release), privateKey).toString("base64");

  const catalog = { schema: SCHEMA, releases: [release] };
  const rawCatalog = JSON.stringify(catalog);
  const verified = verifyCustomerCatalog(catalog, publicKeyPem);
  const entry = verified.get(fileName);
  if (
    verified.size !== 1 ||
    !entry ||
    entry.filename !== fileName ||
    entry.sha256 !== sha256
  ) {
    fail();
  }

  process.stdout.write(`${rawCatalog}\n`);
}

main().catch(() => {
  process.stderr.write(FAILURE_MESSAGE);
  process.exitCode = 1;
});
