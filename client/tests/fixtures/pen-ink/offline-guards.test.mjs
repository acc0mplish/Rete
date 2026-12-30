import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { buildBundle, requireLocalPath } from "./offline-bundle.mjs";
import { checkedPe } from "./pe-integrity.mjs";

test("Windows path grammar rejects remote namespaces and devices without any I/O", () => {
  for (const path of [
    "\\\\host.invalid\\share\\probe.exe", "//host.invalid/share/probe.exe",
    "\\\\?\\UNC\\host.invalid\\share\\bundle", "\\\\?\\C:\\bundle",
    "\\\\.\\PhysicalDrive0", "\\??\\C:\\bundle", "\\bundle", "C:bundle",
    "C:\\bundle:stream", "C:\\folder:stream\\bundle", "C:\\NUL.txt",
    "C:\\COM1\\probe", "C:\\aux .exe", "C:\\folder.\\probe",
    "C:\\a\\..\\probe", "C:\\bundle\n",
  ]) assert.throws(() => requireLocalPath(path, true), /absolute local path/, path);
  requireLocalPath("D:\\private dir\\bundle", true);
});

test("POSIX host rejects Windows path spellings and streams", () => {
  for (const path of ["//host/share", "\\\\?\\C:\\probe", "C:probe", "/tmp/exe:stream"]) {
    assert.throws(() => requireLocalPath(path, false), /absolute local path/);
  }
  requireLocalPath("/private/tmp/bundle", false);
});

test("output syntax is checked before attempting to open a missing source", async () => {
  const missing = join(process.cwd(), "nonexistent-ink-source.exe");
  await assert.rejects(buildBundle(missing, "D:relative"), /absolute local path/);
  await assert.rejects(buildBundle(missing, missing + ":stream"), /absolute local path/);
});

test("PE limits cover the complete table and every raw range", () => {
  const pe = Buffer.alloc(0x2000);
  pe.write("MZ");
  pe.writeUInt32LE(0x80, 60);
  pe.writeUInt32LE(0x4550, 0x80);
  pe.writeUInt16LE(0x8664, 0x84);
  pe.writeUInt16LE(0xf0, 0x94);
  pe.writeUInt16LE(0x20b, 0x98);
  for (const count of [0, 97]) {
    pe.writeUInt16LE(count, 0x86);
    assert.throws(() => checkedPe(pe), /section table/);
  }
  pe.writeUInt16LE(2, 0x86);
  const second = 0x188 + 40;
  assert.throws(() => checkedPe(pe.subarray(0, second + 39)), /section table/);
  pe.writeUInt32LE(0x100, second + 16);
  for (const start of [0, second, 0x1f01, 0xffffffff]) {
    pe.writeUInt32LE(start, second + 20);
    assert.throws(() => checkedPe(pe), /section data/);
  }
  pe.writeUInt32LE(0x1f00, second + 20);
  assert.equal(checkedPe(pe), pe);
});
