import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, truncate, writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { exactTrace, inspectWindowsStroke } from "../pen-vm/pressure-stream.mjs";
import { buildBundle } from "./offline-bundle.mjs";
const payload = ["rete-pen-ink.exe", "trace.txt", "verify-package.ps1"];
const manifest = "SHA256SUMS.txt";
const cli = fileURLToPath(new URL("./offline-bundle.mjs", import.meta.url));
function inertAmd64Pe() {
  const bytes = Buffer.alloc(0x400);
  bytes.write("MZ", 0, "ascii");
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.write("PE\0\0", 0x80, "ascii");
  bytes.writeUInt16LE(0x8664, 0x84);
  bytes.writeUInt16LE(1, 0x86);
  bytes.writeUInt16LE(0xf0, 0x94);
  bytes.writeUInt16LE(0x22, 0x96);
  const optional = 0x98, section = optional + 0xf0;
  bytes.writeUInt16LE(0x20b, optional);
  bytes.writeUInt32LE(0x200, optional + 8);
  bytes.writeBigUInt64LE(0x140000000n, optional + 24);
  bytes.writeUInt32LE(0x1000, optional + 32);
  bytes.writeUInt32LE(0x200, optional + 36);
  bytes.writeUInt32LE(0x2000, optional + 56);
  bytes.writeUInt32LE(0x200, optional + 60);
  bytes.writeUInt16LE(3, optional + 68);
  bytes.writeUInt32LE(16, optional + 108);
  // Leave the entry point zero and provide only a read-only data section.
  bytes.write(".rdata", section, "ascii");
  bytes.writeUInt32LE(1, section + 8);
  bytes.writeUInt32LE(0x1000, section + 12);
  bytes.writeUInt32LE(0x200, section + 16);
  bytes.writeUInt32LE(0x200, section + 20);
  bytes.writeUInt32LE(0x40000040, section + 36);
  return bytes;
}
async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "rete-ink-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const exe = join(root, "source.exe");
  const out = join(root, "bundle with spaces");
  const bytes = inertAmd64Pe();
  await writeFile(exe, bytes, { mode: 0o600 });
  return { root, exe, out, bytes };
}
async function checksums(out) {
  const lines = await Promise.all(payload.map(async (name) => {
    const digest = createHash("sha256").update(await readFile(join(out, name))).digest("hex");
    return `${digest}  ${name}\n`;
  }));
  return Buffer.from(lines.join(""), "ascii");
}
test("CLI writes the exact private bundle and canonical payload bytes", async (t) => {
  const { root, exe, out, bytes } = await fixture(t);
  const result = spawnSync(process.execPath, [cli, "--exe", exe, "--out", out], {
    cwd: root, encoding: "utf8", timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual((await readdir(out)).sort(), [...payload, manifest].sort());
  const directory = await lstat(out);
  assert.ok(directory.isDirectory());
  if (process.platform !== "win32") assert.equal(directory.mode & 0o077, 0);
  for (const name of [...payload, manifest]) {
    const entry = await lstat(join(out, name));
    assert.ok(entry.isFile() && entry.nlink === 1, name);
    if (process.platform !== "win32") assert.equal(entry.mode & 0o077, 0);
  }
  assert.deepEqual(await readFile(join(out, payload[0])), bytes);
  assert.deepEqual(await readFile(join(out, payload[1])),
    Buffer.from(exactTrace(inspectWindowsStroke()), "utf8"));
  assert.deepEqual(await readFile(join(out, payload[2])),
    await readFile(new URL("./verify-package.ps1", import.meta.url)));
  assert.deepEqual(await readFile(join(out, manifest)), await checksums(out));
});
const sectionCases = [
  ["missing table", pe => pe.subarray(0, 0x188)],
  ["raw data past EOF", pe => pe.writeUInt32LE(0x201, 0x198)],
];
test("builder rejects malformed, unsupported, and oversized PE inputs", async (t) => {
  const { exe, out, root } = await fixture(t);
  const cases = [
    ...sectionCases,
    ["bad DOS signature", (pe) => pe.fill(0, 0, 2)],
    ["bad PE signature", (pe) => pe.fill(0, 0x80, 0x84)],
    ["PE offset outside file", (pe) => pe.writeUInt32LE(0xffffffff, 0x3c)],
    ["ARM64 machine", (pe) => pe.writeUInt16LE(0xaa64, 0x84)],
    ["PE32 magic", (pe) => pe.writeUInt16LE(0x10b, 0x98)],
    ["truncated optional header", (pe) => pe.subarray(0, 0x99)],
  ];
  for (const [label, corrupt] of cases) {
    const pe = inertAmd64Pe();
    const changed = corrupt(pe);
    await writeFile(exe, Buffer.isBuffer(changed) ? changed : pe);
    await assert.rejects(buildBundle(exe, out), label);
    await assert.rejects(lstat(out), { code: "ENOENT" });
  }
  await writeFile(exe, inertAmd64Pe());
  await truncate(exe, 32 * 1024 * 1024 + 1);
  await assert.rejects(buildBundle(exe, out), "oversized PE");
  await assert.rejects(lstat(out), { code: "ENOENT" });
  await assert.rejects(buildBundle(root, out), "directory source");
});
test("builder requires absolute paths and preserves existing output", async (t) => {
  const { exe, out } = await fixture(t);
  await assert.rejects(buildBundle("source.exe", out));
  await assert.rejects(buildBundle(exe, "relative-bundle"));
  await mkdir(out, { mode: 0o700 });
  const sentinel = join(out, payload[0]);
  await writeFile(sentinel, "keep");
  await assert.rejects(buildBundle(exe, out));
  assert.deepEqual(await readdir(out), [payload[0]]);
  assert.equal(await readFile(sentinel, "utf8"), "keep");
});
test("builder rejects source links and linked output directories", async (t) => {
  const { root, exe, out } = await fixture(t);
  const linkedExe = join(root, "linked.exe");
  const target = join(root, "untouched");
  await mkdir(target, { mode: 0o700 });
  const hard = join(root, "hard.exe");
  await link(exe, hard);
  await assert.rejects(buildBundle(hard, out));
  await rm(hard);
  if (process.platform !== "win32") {
    await chmod(exe, 0o644);
    await assert.rejects(buildBundle(exe, out));
    await chmod(exe, 0o600);
    await chmod(target, 0o755);
    await assert.rejects(buildBundle(exe, join(target, "bundle")));
    await chmod(target, 0o700);
  }
  try {
    await symlink(exe, linkedExe, "file");
  } catch (error) {
    if (process.platform !== "win32" || error.code !== "EPERM") throw error;
    return t.skip("Windows symlink creation is unavailable");
  }
  await assert.rejects(buildBundle(linkedExe, out));
  await assert.rejects(lstat(out), { code: "ENOENT" });
  await symlink(root, out, "junction");
  await assert.rejects(buildBundle(join(out, "source.exe"), join(root, "other")));
  await assert.rejects(buildBundle(exe, join(out, "untouched", "bundle")));
  await assert.rejects(buildBundle(exe, out));
  assert.ok((await lstat(out)).isSymbolicLink());
  assert.deepEqual(await readdir(target), []);
});
test("PowerShell verifies offline and rejects tampering and bad metadata", async (t) => {
  const { root, exe, out, bytes } = await fixture(t);
  const run = (...args) => spawnSync("pwsh", ["-NoLogo", "-NoProfile", "-NonInteractive", ...args],
    { cwd: root, encoding: "utf8", timeout: 15_000 });
  const probe = run("-Command", "exit 0");
  if (probe.error?.code === "ENOENT") return t.skip("pwsh is unavailable");
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
  await buildBundle(exe, out);
  const verify = () => run("-File", join(out, payload[2]));
  const valid = verify();
  assert.ifError(valid.error);
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stdout.replace(/\r\n/g, "\n"), "RETE_INK_PACKAGE_V1 verified=3\n");
  const reject = (label) => {
    const result = verify();
    assert.ok(Number.isInteger(result.status) && result.status !== 0, label);
    assert.doesNotMatch(result.stdout, /RETE_INK_PACKAGE_V1 verified=3/, label);
  };
  const [packedExe, trace, sums] = [payload[0], payload[1], manifest].map(name => join(out, name));
  const canonicalTrace = await readFile(trace);
  await writeFile(join(out, "extra.txt"), "");
  reject("extra file");
  await rm(join(out, "extra.txt"));
  await rm(trace);
  reject("missing trace");
  await writeFile(trace, canonicalTrace);
  const changed = Buffer.from(bytes);
  changed[changed.length - 1] = 1;
  await writeFile(packedExe, changed);
  reject("payload checksum mismatch");
  await writeFile(packedExe, bytes);
  const canonicalSums = await readFile(sums, "ascii");
  await writeFile(sums, canonicalSums.replace(/\n/g, "\r\n"));
  reject("noncanonical manifest metadata");
  for (const [label, corrupt] of [...sectionCases, ["wrong machine", pe => pe.writeUInt16LE(0xaa64, 0x84)]]) {
    const copy = Buffer.from(bytes);
    const result = corrupt(copy);
    await writeFile(packedExe, Buffer.isBuffer(result) ? result : copy);
    await writeFile(sums, await checksums(out));
    reject("rehashed PE with " + label);
  }
  await writeFile(packedExe, bytes);
  await writeFile(trace, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), canonicalTrace]));
  await writeFile(sums, await checksums(out));
  reject("rehashed trace with BOM");
});
