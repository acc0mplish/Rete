import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const name = "rete-package-notices.html";

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "rete-notices-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const client = path.join(root, "client");
  const dist = path.join(client, "output");
  const pub = path.join(client, "public");
  const bin = path.join(client, "node_modules/vite/bin");
  for (const dir of [pub, bin, path.join(client, "scripts")]) mkdirSync(dir, { recursive: true });
  symlinkSync(path.resolve(import.meta.dirname, "../../scripts"), path.join(root, "scripts"), "junction");
  for (const file of ["build-profile.mjs", "white-label.mjs"]) {
    copyFileSync(path.join(import.meta.dirname, file), path.join(client, "scripts", file));
  }
  copyFileSync(path.resolve(import.meta.dirname, "../public/libopus-NOTICES.txt"), path.join(pub, "libopus-NOTICES.txt"));
  // Exercise the actual build hook and Python validator with only Vite's public copy simulated.
  writeFileSync(path.join(bin, "vite.js"), `
    const fs = require("node:fs");
    const out = process.argv[process.argv.indexOf("--outDir") + 1];
    fs.rmSync(out, { recursive: true, force: true });
    fs.cpSync("public", out, { recursive: true });
    fs.writeFileSync(out + "/module-chunks.json", JSON.stringify({
      profile: process.env.RETE_PROFILE, pilotFeatures: [],
    }));
  `);
  function build(platform, profile = "full", generate = false) {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(RETE_|TAURI_|AIRHAND_)/.test(key)) delete env[key];
    env.RETE_PROFILE = profile;
    if (platform) env.TAURI_ENV_PLATFORM = platform;
    if (generate) env.RETE_PACKAGE_NOTICES = "1";
    return spawnSync(process.execPath, ["scripts/build-profile.mjs", "--no-typecheck", "--out", "output"],
      { cwd: client, env, encoding: "utf8" });
  }
  return { build, staged: path.join(pub, name), packaged: path.join(dist, name) };
}

test("local desktop notices stay in output and disappear on ordinary rebuilds", (t) => {
  const { build, staged, packaged } = fixture(t);
  const local = build("linux", "controller", true);
  assert.equal(local.status, 0, local.stderr);
  assert.match(readFileSync(packaged, "utf8"), / · controller · linux</);
  assert.equal(existsSync(staged), false);
  for (const platform of [undefined, "macos"]) {
    const ordinary = build(platform);
    assert.equal(ordinary.status, 0, ordinary.stderr);
    assert.equal(existsSync(packaged), false);
  }
});

test("release staging accepts only matching desktop notices before Vite runs", (t) => {
  const { build, staged, packaged } = fixture(t);
  const initial = build("linux", "full", true);
  assert.equal(initial.status, 0, initial.stderr);
  copyFileSync(packaged, staged);
  const release = build("linux");
  assert.equal(release.status, 0, release.stderr);
  assert.deepEqual(readFileSync(packaged), readFileSync(staged));
  rmSync(packaged);
  for (const [platform, profile] of [[undefined], ["linux", "controller"], ["macos"], ["darwin"]]) {
    const result = build(platform, profile);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(existsSync(packaged), false);
  }
  const html = readFileSync(staged, "utf8");
  const stale = html.replace(/\d+\.\d+\.\d+ · full · linux/, "0.0.0-old · full · linux");
  assert.notEqual(stale, html);
  writeFileSync(staged, stale);
  assert.equal(build("linux").status, 1);
  assert.equal(existsSync(packaged), false);
});

test("Tauri darwin builds generate and stage macos notices", (t) => {
  const { build, staged, packaged } = fixture(t);
  const generated = build("darwin", "full", true);
  assert.equal(generated.status, 0, generated.stderr);
  assert.match(readFileSync(packaged, "utf8"), / · full · macos</);
  assert.equal(existsSync(staged), false);

  copyFileSync(packaged, staged);
  rmSync(packaged);
  const release = build("darwin");
  assert.equal(release.status, 0, release.stderr);
  assert.deepEqual(readFileSync(packaged), readFileSync(staged));
});
