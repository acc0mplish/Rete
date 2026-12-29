import assert from "node:assert/strict";
import test from "node:test";
import type { SavedDevice } from "../src/lib/api.ts";
import { MAX_BACKUP_BYTES, openBackup, sealBackup } from "../src/lib/backup-crypto.ts";
import { collectBackup, parseBackup, type BackupMetadata } from "../src/lib/backup-metadata.ts";

const passphrase = "  synthetic cafe\u0301 ";
const toolbar = { autoHide: false, stats: true, encoder: false };
const metadata: BackupMetadata = {
  version: 1,
  toolbar,
  devices: [
    { ref: "ab".repeat(32), view: -1 },
    { ref: "cd".repeat(32), view: 0 },
    { ref: "ef".repeat(32), view: 150 },
  ],
};

test("round trips canonical metadata and rejects a normalized password", async () => {
  const sealed = await sealBackup(metadata, passphrase);
  const padded = new Uint8Array(sealed.length + 2);
  padded.set(sealed, 1);
  const view = padded.subarray(1, -1);
  assert.deepEqual(await openBackup(view, passphrase), parseBackup(metadata));
  await assert.rejects(openBackup(view, passphrase.normalize("NFC")), /^Error: Unable to open backup$/);
  await assert.rejects(openBackup(view, passphrase.trim()), /^Error: Unable to open backup$/);
});

test("round trips only allowed metadata from a synthetic saved device", async () => {
  const device: SavedDevice = {
    server: "server-sentinel.invalid",
    code: "482913",
    alias: "alias-sentinel",
    name: "name-sentinel",
    os: "os-sentinel",
    resume: Array.from({ length: 16 }, () => 231),
    lastUsed: 9876543210,
    quality: null,
    viewStyle: { mode: "localFit" },
    hostKey: "91ab".repeat(16),
  };
  const collected = await collectBackup(toolbar, [device]);
  const sealed = await sealBackup(collected, passphrase);
  const restored = await openBackup(sealed, passphrase);
  const ref = restored.devices[0]?.ref;
  assert.match(ref ?? "", /^[0-9a-f]{64}$/);
  assert.notEqual(ref, device.hostKey);
  assert.deepEqual(restored, { version: 1, toolbar, devices: [{ ref, view: -1 }] });
  const decoded = new TextDecoder().decode(sealed);
  for (const sentinel of [device.server, device.alias!, device.name, device.os, device.hostKey!]) {
    assert.ok(!decoded.includes(sentinel));
  }
});

test("resealing varies the salt, IV and ciphertext", async () => {
  const [first, second] = await Promise.all([
    sealBackup(metadata, passphrase),
    sealBackup(metadata, passphrase),
  ]);
  assert.equal(first.length, second.length);
  assert.notDeepEqual(first.subarray(9, 25), second.subarray(9, 25));
  assert.notDeepEqual(first.subarray(25, 37), second.subarray(25, 37));
  assert.notDeepEqual(first.subarray(37, -16), second.subarray(37, -16));
});

test("rejects tampered headers, ciphertext and tag, truncation, and oversized files", async () => {
  const sealed = await sealBackup(metadata, passphrase);
  for (const offset of [0, 8, 9, 25, 37, sealed.length - 1]) {
    const corrupt = sealed.slice();
    corrupt[offset] ^= 1;
    await assert.rejects(openBackup(corrupt, passphrase), /^Error: Unable to open backup$/);
  }
  const extended = new Uint8Array(sealed.length + 1);
  extended.set(sealed);
  for (const invalid of [sealed.subarray(0, 53), sealed.subarray(0, -1), extended,
    new Uint8Array(MAX_BACKUP_BYTES + 1)]) {
    await assert.rejects(openBackup(invalid, passphrase), /^Error: Unable to open backup$/);
  }
});

test("rejects extra fields, duplicate refs, oversized metadata and malformed passwords", async () => {
  const invalidMetadata = [
    { ...metadata, extra: "extra-sentinel" },
    { ...metadata, devices: [metadata.devices[0], metadata.devices[0]] },
    {
      ...metadata,
      devices: Array.from({ length: 900 }, (_, index) => ({
        ref: index.toString(16).padStart(64, "0"),
        view: 400,
      })),
    },
  ];
  for (const invalid of invalidMetadata) {
    await assert.rejects(sealBackup(invalid, passphrase), /^Error: Unable to seal backup$/);
  }
  const sealed = await sealBackup(metadata, passphrase);
  for (const invalid of ["x".repeat(11), "x".repeat(257), passphrase + "\ud800", "\udc00" + passphrase]) {
    await assert.rejects(sealBackup(metadata, invalid), /^Error: Unable to seal backup$/);
    await assert.rejects(openBackup(sealed, invalid), /^Error: Unable to open backup$/);
  }
});

test("counts valid surrogate pairs as two UTF-16 units", async () => {
  for (const units of [12, 256]) {
    const password = "x".repeat(units - 2) + "\u{1f680}";
    const sealed = await sealBackup(metadata, password);
    assert.deepEqual(await openBackup(sealed, password), metadata);
  }
});

test("rejects authenticated payloads with unknown metadata fields", async () => {
  const encoder = new TextEncoder();
  const header = new Uint8Array(37);
  header.set(encoder.encode("RETEBACK"));
  header[8] = 1;
  crypto.getRandomValues(header.subarray(9));
  const material = await crypto.subtle.importKey(
    "raw", encoder.encode(passphrase), "PBKDF2", false, ["deriveKey"],
  );
  const key = await crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: header.subarray(9, 25), iterations: 600_000, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: header.subarray(25), additionalData: header, tagLength: 128 },
    key,
    encoder.encode(JSON.stringify({ ...metadata, extra: "extra-sentinel" })),
  );
  const sealed = new Uint8Array(header.length + ciphertext.byteLength);
  sealed.set(header);
  sealed.set(new Uint8Array(ciphertext), header.length);
  await assert.rejects(openBackup(sealed, passphrase), /^Error: Unable to open backup$/);
});
