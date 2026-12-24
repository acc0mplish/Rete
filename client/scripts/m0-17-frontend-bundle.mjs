#!/usr/bin/env node
// Convert a built client's `module-chunks.json` into an M0-17 artifact bundle.
//
// Usage: node scripts/m0-17-frontend-bundle.mjs --dist DIR --out FILE
// Each active module boundary becomes a `chunk` artifact whose name is the
// emitted file and whose content carries the module id and entry path, so the
// M0-17 harness classifies excluded module chunks (and xterm) correctly.
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
let dist = null;
let out = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--dist") dist = args[++i];
  else if (args[i] === "--out") out = args[++i];
  else throw new Error(`unknown option: ${args[i]}`);
}
if (!dist || !out) throw new Error("use --dist DIR --out FILE");

const manifest = JSON.parse(fs.readFileSync(path.join(dist, "module-chunks.json"), "utf8"));
const artifacts = [];
const seen = new Set();
let bytes = 0;
const add = (file, content) => {
  if (seen.has(file)) return;
  seen.add(file);
  const full = path.join(dist, file);
  if (fs.existsSync(full)) bytes += fs.statSync(full).size;
  artifacts.push({ kind: "chunk", name: file, content });
};
for (const boundary of manifest.boundaries) {
  if (!boundary.present) continue;
  for (const file of boundary.files) {
    add(file, `module:${boundary.module} entry:client/src/modules/entries/${boundary.entry}.tsx`);
  }
}
for (const file of manifest.dependencyFiles) add(file, file);
for (const file of manifest.dependencyChunks) {
  const boundary = manifest.boundaries.find((item) => item.files.includes(file));
  add(file, boundary ? `module:${boundary.module} entry:client/src/modules/entries/${boundary.entry}.tsx` : file);
}
const bundle = {
  build: { succeeded: true },
  binary: { bytes },
  artifacts,
};
fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
fs.writeFileSync(out, JSON.stringify(bundle, null, 2) + "\n");
console.log(`wrote ${artifacts.length} artifacts (${bytes} bytes) to ${out}`);
