import { createPublicKey, verify } from "node:crypto";
import { parseSupportReleaseMetadata } from "../../../client/src/support/releaseMetadata.ts";

const RELEASE_SCHEMA = "rete.support.customer-releases.v1";
const METADATA_BASE_URL = "https://release.invalid";
const DOWNLOAD_PREFIX = "/downloads/";
const FILE_NAME_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,199}$/;
const ED25519_SIGNATURE_BYTES = 64;
const ED25519_SPKI_BYTES = 44;
// SubjectPublicKeyInfo prefix for an Ed25519 key (RFC 8410), including the 32-byte key length.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const PUBLIC_PEM_PATTERN =
  /^-----BEGIN PUBLIC KEY-----\r?\n([A-Za-z0-9+/]+={0,2})\r?\n-----END PUBLIC KEY-----\r?\n?$/;

function decodeCanonicalBase64(value, expectedBytes) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    return null;
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== expectedBytes || bytes.toString("base64") !== value) return null;
  return bytes;
}

function loadEd25519PublicKey(publicKeyPem) {
  if (typeof publicKeyPem !== "string") {
    throw new Error("Customer release public key must be an Ed25519 public PEM string");
  }
  const match = PUBLIC_PEM_PATTERN.exec(publicKeyPem);
  if (!match) {
    throw new Error("Customer release key must be a public PEM, not a private key");
  }
  const der = decodeCanonicalBase64(match[1], ED25519_SPKI_BYTES);
  if (!der || !der.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)) {
    throw new Error("Customer release key must be an Ed25519 public key");
  }
  let key;
  try {
    const canonicalPem = `-----BEGIN PUBLIC KEY-----\n${match[1]}\n-----END PUBLIC KEY-----\n`;
    key = createPublicKey({ key: canonicalPem, format: "pem", type: "spki" });
  } catch {
    throw new Error("Customer release public key is not valid PEM");
  }
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") {
    throw new Error("Customer release key must be an Ed25519 public key");
  }
  return key;
}

/**
 * Builds the exact UTF-8 JSON bytes signed for a raw catalog release entry.
 */
export function releasePayload(release) {
  return Buffer.from(
    JSON.stringify([
      RELEASE_SCHEMA,
      release.role,
      release.platform,
      release.arch,
      release.channel,
      release.version,
      release.url,
      release.sha256,
      "ed25519",
      release.signature.keyId,
    ]),
    "utf8",
  );
}

/**
 * Verifies a parsed customer-release catalog and returns downloadable artifacts
 * keyed by canonical filename. The caller owns all key-file and environment I/O.
 */
export function verifyCustomerCatalog(raw, publicKeyPem) {
  const publicKey = loadEd25519PublicKey(publicKeyPem);
  const catalog = parseSupportReleaseMetadata(raw, METADATA_BASE_URL);
  if (!catalog) throw new Error("Customer release catalog is malformed");
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.releases)) {
    throw new Error("Customer release catalog is malformed");
  }

  const verified = new Map();
  const environments = new Set();

  for (let index = 0; index < catalog.releases.length; index += 1) {
    const release = catalog.releases[index];
    const rawRelease = raw.releases[index];
    if (!release || !rawRelease || typeof rawRelease !== "object") {
      throw new Error("Customer release catalog entry is malformed");
    }
    if (release.role !== "customer") {
      throw new Error(`Release ${release.fileName} must have the customer role`);
    }
    if (release.signature.algorithm !== "ed25519") {
      throw new Error(`Release ${release.fileName} must use ed25519`);
    }

    const fileName = release.fileName;
    if (!FILE_NAME_PATTERN.test(fileName)) {
      throw new Error(`Release filename is not canonical: ${fileName}`);
    }
    const canonicalPath = `${DOWNLOAD_PREFIX}${fileName}`;
    if (rawRelease.url !== canonicalPath || release.href !== canonicalPath) {
      throw new Error(`Release path is not canonical: ${rawRelease.url}`);
    }
    if (verified.has(fileName)) {
      throw new Error(`Duplicate release filename: ${fileName}`);
    }

    const environment = JSON.stringify([release.platform, release.arch, release.channel, release.version]);
    if (environments.has(environment)) {
      throw new Error(`Duplicate release environment for ${fileName}`);
    }

    const signature = decodeCanonicalBase64(release.signature.value, ED25519_SIGNATURE_BYTES);
    if (!signature) {
      throw new Error(`Release ${fileName} has a noncanonical or wrong-length signature`);
    }
    let valid = false;
    try {
      valid = verify(null, releasePayload(rawRelease), publicKey, signature) === true;
    } catch {
      valid = false;
    }
    if (!valid) {
      throw new Error(`Release ${fileName} has an invalid signature`);
    }

    verified.set(fileName, { filename: fileName, sha256: release.sha256 });
    environments.add(environment);
  }

  return verified;
}
