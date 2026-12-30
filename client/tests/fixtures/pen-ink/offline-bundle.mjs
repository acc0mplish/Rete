import { spawnSync } from "node:child_process";
import { checkedPe } from "./pe-integrity.mjs";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { dirname, join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { exactTrace, inspectWindowsStroke } from "../pen-vm/pressure-stream.mjs";

const executableName = "rete-pen-ink.exe";
const maximumExecutableSize = 32 * 1024 * 1024;

const verifierPath = fileURLToPath(new URL("./verify-package.ps1", import.meta.url));

function requirePrivate(stat) {
  if (process.platform !== "win32" && (stat.uid !== process.getuid() || (stat.mode & 0o077))) {
    throw new Error("Expected an owner-only path");
  }
}

const device = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;

export function requireLocalPath(path, windows = process.platform === "win32") {
  const canonical = windows
    ? /^[A-Za-z]:\\/.test(path) && win32.normalize(path) === path && !path.endsWith("\\")
    : posix.isAbsolute(path) && posix.normalize(path) === path && !path.endsWith("/") && !path.includes("\\");
  const parts = path.slice(windows ? 3 : 1).split(windows ? "\\" : "/");
  if (!canonical || parts.some(part => /[:\x00-\x1f]/.test(part) ||
      (windows && (device.test(part) || /[. ]$/.test(part))))) {
    throw new Error("Expected a canonical absolute local path");
  }
}

function requireLocalDrives(paths) {
  const root = process.env.SystemRoot;
  requireLocalPath(root, true);
  const powershell = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const drives = [...new Set(paths.map(path => path[0].toUpperCase()))];
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "foreach ($letter in [Console]::ReadLine().ToCharArray()) {",
    "  if ([IO.DriveInfo]::new([string]$letter).DriveType -notin 'Fixed','Removable','Ram') { exit 1 }",
    "  [Console]::Write([string]$letter)",
    "}",
  ].join("\n");
  const result = spawnSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
    { cwd: root, input: drives.join("") + "\n", encoding: "utf8", timeout: 5000, windowsHide: true });
  if (result.status !== 0 || result.stdout !== drives.join("")) throw new Error("Expected local Windows drives");
}

function checkParent(path, privateParent = true) {
  requireLocalPath(path);
  const parent = dirname(path);
  const ancestors = [];
  for (let dir = parent; ; dir = dirname(dir)) {
    ancestors.push(dir);
    if (dir === dirname(dir)) break;
  }
  for (const dir of ancestors.reverse()) {
    const stat = lstatSync(dir);
    if (!stat.isDirectory()) throw new Error("Expected unlinked directory ancestors");
    if (dir === parent && privateParent) requirePrivate(stat);
  }
}

function sameEntry(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function readBounded(path, limit, privateInput) {
  checkParent(path, privateInput);
  const before = lstatSync(path);
  if (!before.isFile() || before.nlink !== 1 || !before.size || before.size > limit) {
    throw new Error("Expected a bounded, unlinked regular file");
  }
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0));
  try {
    const current = fstatSync(fd);
    if (!current.isFile() || current.nlink !== 1 || current.size !== before.size ||
        !sameEntry(current, before)) throw new Error("Input changed before reading");
    if (privateInput) requirePrivate(current);
    const bytes = Buffer.alloc(current.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, size);
      if (!count) break;
      size += count;
    }
    const after = fstatSync(fd);
    checkParent(path, privateInput);
    if (size !== current.size || after.nlink !== 1 || after.ctimeMs !== current.ctimeMs ||
        !sameEntry(after, lstatSync(path))) throw new Error("Input changed during reading");
    return bytes.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}

export async function buildBundle(exe, out) {
  const paths = [out, exe, verifierPath];
  for (const path of paths) requireLocalPath(path);
  if (process.platform === "win32") requireLocalDrives(paths);
  checkParent(out);
  const files = [
    [executableName, checkedPe(readBounded(exe, maximumExecutableSize, true))],
    ["trace.txt", exactTrace(inspectWindowsStroke())],
    ["verify-package.ps1", readBounded(verifierPath, 64 * 1024, false)],
  ];
  const sums = files.map(([name, data]) =>
    `${createHash("sha256").update(data).digest("hex")}  ${name}\n`).join("");
  files.push(["SHA256SUMS.txt", sums]);

  checkParent(out);
  mkdirSync(out, { mode: 0o700 });
  const directory = lstatSync(out);
  requirePrivate(directory);
  // Publish the manifest last. Path-based cleanup could delete a replacement.
  for (const [name, data] of files) {
    const path = join(out, name);
    checkParent(path);
    if (!sameEntry(directory, lstatSync(out))) throw new Error("Bundle directory replaced");
    writeFileSync(path, data, { flag: "wx", mode: 0o600 });
  }
}

if (import.meta.main) {
  const [exeFlag, exe, outFlag, out, ...extra] = process.argv.slice(2);
  try {
    if (exeFlag !== "--exe" || outFlag !== "--out" || !out || extra.length) {
      throw new Error("Usage: node offline-bundle.mjs --exe ABS --out ABS");
    }
    await buildBundle(exe, out);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
