import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import type { SavedDevice } from "../src/lib/api.ts";
import { openBackup, sealBackup } from "../src/lib/backup-crypto.ts";
import { collectBackup, parseBackup, type BackupMetadata } from "../src/lib/backup-metadata.ts";

const passphrase = "synthetic backup fixture phrase";
const encoder = new TextEncoder();
const seed = "synthetic-otp-seed-fixture-651";
const seedBytes = encoder.encode(seed);
const toolbar = { autoHide: false, stats: true, encoder: false };
const device: SavedDevice = {
  server: "backup-fixture.invalid",
  code: "472918",
  alias: null,
  name: "Synthetic device",
  os: "",
  resume: [],
  lastUsed: 1,
  quality: null,
  hostKey: "a1".repeat(32),
  viewStyle: { mode: "localFit" },
};
const fields = ["otpSeed", "totpSeed", "otp_seed", "totp_seed", "secret"];
const headerLength = 37;

async function envelopeKey(header: Uint8Array<ArrayBuffer>, usage: "encrypt" | "decrypt") {
  const material = await crypto.subtle.importKey(
    "raw", encoder.encode(passphrase), "PBKDF2", false, ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: header.subarray(9, 25), iterations: 600_000, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

function envelopeParams(header: Uint8Array<ArrayBuffer>): AesGcmParams {
  return { name: "AES-GCM", iv: header.subarray(25), additionalData: header, tagLength: 128 };
}

async function authenticateFixture(value: unknown) {
  const header = new Uint8Array(headerLength);
  header.set(encoder.encode("RETEBACK"));
  header[8] = 1;
  crypto.getRandomValues(header.subarray(9));
  const key = await envelopeKey(header, "encrypt");
  const ciphertext = await crypto.subtle.encrypt(
    envelopeParams(header), key, encoder.encode(JSON.stringify(value)),
  );
  const envelope = new Uint8Array(header.length + ciphertext.byteLength);
  envelope.set(header);
  envelope.set(new Uint8Array(ciphertext), header.length);
  return envelope;
}

test("production backup excludes synthetic OTP fields and bytes from decrypted JSON", async () => {
  const decoratedDevice = { ...device, otpSeed: seed, totp_seed: Array.from(seedBytes) };
  const metadata = await collectBackup(toolbar, [decoratedDevice]);
  const ref = metadata.devices[0]?.ref;
  assert.equal(typeof ref === "string" && /^[0-9a-f]{64}$/.test(ref) && ref !== device.hostKey,
    true, "Expected one derived device reference.");
  const expected = { version: 1, toolbar, devices: [{ ref, view: -1 }] };
  const sealed = await sealBackup(metadata, passphrase);
  const header = sealed.subarray(0, headerLength);
  const key = await envelopeKey(header, "decrypt");
  const bytes = Buffer.from(await crypto.subtle.decrypt(
    envelopeParams(header), key, sealed.subarray(headerLength),
  ));
  const forbidden = [
    ...fields.map(field => JSON.stringify(field)),
    seedBytes,
    JSON.stringify(Array.from(seedBytes)),
    Buffer.from(seedBytes).toString("hex"),
    Buffer.from(seedBytes).toString("base64"),
  ];
  assert.equal(forbidden.every(value => !bytes.includes(value)), true,
    "Decrypted backup contained an OTP field or synthetic seed representation.");
  assert.equal(bytes.equals(Buffer.from(JSON.stringify(expected))), true,
    "Decrypted backup differed from the exact metadata JSON.");
  assert.equal(isDeepStrictEqual(await openBackup(sealed, passphrase), expected), true,
    "Production restore differed from the expected metadata.");
});

test("production backup rejects OTP fields at every metadata record boundary", async () => {
  const metadata: BackupMetadata = {
    version: 1,
    toolbar,
    devices: [{ ref: "b2".repeat(32), view: -1 }],
  };
  const control = await authenticateFixture(metadata);
  assert.equal(isDeepStrictEqual(await openBackup(control, passphrase), metadata), true,
    "Authenticated fixture control did not open.");
  const invalid = [
    { ...metadata, otpSeed: seed },
    { ...metadata, toolbar: { ...toolbar, totpSeed: seed } },
    { ...metadata, devices: [{ ...metadata.devices[0], totp_seed: Array.from(seedBytes) }] },
  ];
  for (const candidate of invalid) {
    assert.throws(() => parseBackup(candidate), /^Error: Invalid backup metadata$/);
    await assert.rejects(sealBackup(candidate, passphrase), /^Error: Unable to seal backup$/);
    const envelope = await authenticateFixture(candidate);
    await assert.rejects(openBackup(envelope, passphrase), /^Error: Unable to open backup$/);
  }
});
