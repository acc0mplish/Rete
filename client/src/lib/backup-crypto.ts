import { parseBackup, type BackupMetadata } from "./backup-metadata.ts";

export const MAX_BACKUP_BYTES = 64 * 1024;

const encoder = new TextEncoder();
const magic = encoder.encode("RETEBACK");
const version = 1;
const saltBytes = 16;
const ivBytes = 12;
const tagBits = 128;
const tagBytes = tagBits / 8;

// V1: magic | version | salt | IV | ciphertext | authentication tag.
// The entire fixed header is authenticated as additional data.
const saltOffset = magic.length + 1;
const ivOffset = saltOffset + saltBytes;
const headerBytes = ivOffset + ivBytes;
const maxPlaintextBytes = MAX_BACKUP_BYTES - headerBytes - tagBytes;

function encodePassphrase(passphrase: string): Uint8Array<ArrayBuffer> {
  if (typeof passphrase !== "string" || passphrase.length < 12 || passphrase.length > 256) {
    throw new Error("Invalid passphrase");
  }
  for (let index = 0; index < passphrase.length; index++) {
    const unit = passphrase.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = passphrase.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new Error("Invalid passphrase");
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new Error("Invalid passphrase");
    }
  }
  return encoder.encode(passphrase);
}

async function deriveKey(
  password: Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", password, "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: 600_000, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

function cipherParams(header: Uint8Array<ArrayBuffer>): AesGcmParams {
  return {
    name: "AES-GCM",
    iv: header.subarray(ivOffset),
    additionalData: header,
    tagLength: tagBits,
  };
}

export async function sealBackup(
  value: BackupMetadata,
  passphrase: string,
): Promise<Uint8Array<ArrayBuffer>> {
  try {
    const password = encodePassphrase(passphrase);
    const metadata = parseBackup(value);
    const plaintext = encoder.encode(JSON.stringify(metadata));
    if (plaintext.length > maxPlaintextBytes) throw new Error("Backup too large");

    const header = new Uint8Array(headerBytes);
    header.set(magic);
    header[magic.length] = version;
    crypto.getRandomValues(header.subarray(saltOffset));
    const key = await deriveKey(password, header.subarray(saltOffset, ivOffset), "encrypt");
    const ciphertext = await crypto.subtle.encrypt(cipherParams(header), key, plaintext);
    const envelope = new Uint8Array(headerBytes + ciphertext.byteLength);
    envelope.set(header);
    envelope.set(new Uint8Array(ciphertext), headerBytes);
    return envelope;
  } catch {
    throw new Error("Unable to seal backup");
  }
}

export async function openBackup(bytes: Uint8Array, passphrase: string): Promise<BackupMetadata> {
  try {
    if (bytes.byteLength <= headerBytes + tagBytes || bytes.byteLength > MAX_BACKUP_BYTES) {
      throw new Error("Invalid backup length");
    }
    // Snapshot the supplied view before awaiting key derivation.
    const envelope = new Uint8Array(bytes);
    if (envelope[magic.length] !== version || !magic.every((byte, index) => envelope[index] === byte)) {
      throw new Error("Invalid backup header");
    }
    const password = encodePassphrase(passphrase);
    const header = envelope.subarray(0, headerBytes);
    const key = await deriveKey(password, header.subarray(saltOffset, ivOffset), "decrypt");
    const plaintext = await crypto.subtle.decrypt(
      cipherParams(header),
      key,
      envelope.subarray(headerBytes),
    );
    return parseBackup(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext)));
  } catch {
    throw new Error("Unable to open backup");
  }
}
