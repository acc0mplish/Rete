#!/usr/bin/env node
// Convert a built client's `module-chunks.json` into an M0-17 artifact bundle.
//
// Usage: node scripts/m0-17-frontend-bundle.mjs --dist DIR --out FILE
// Every emitted dist file becomes a chunk artifact. Boundary files carry the
// owning module and entry path so the harness classifies excluded module
// chunks (and xterm) correctly; non-boundary shared files are still exported
// so excluded code cannot hide in shared chunks. `module-chunks.json` also
// carries `chunkSources` (bundled client source paths per chunk), which the CI
// collector examines against manifest role_code_paths.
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
const boundaryByFile = new Map();
for (const boundary of manifest.boundaries ?? []) {
  if (!boundary.present) continue;
  for (const file of boundary.files) {
    boundaryByFile.set(file, boundary);
  }
}
for (const file of manifest.files ?? []) {
  const boundary = boundaryByFile.get(file);
  add(
    file,
    boundary
      ? `module:${boundary.module} entry:client/src/modules/entries/${boundary.entry}.tsx`
      : `file:${file}`,
  );
}
// Backward-compatible fallback for manifests that do not enumerate every file.
for (const boundary of manifest.boundaries ?? []) {
  if (!boundary.present) continue;
  for (const file of boundary.files) {
    add(file, `module:${boundary.module} entry:client/src/modules/entries/${boundary.entry}.tsx`);
  }
}
for (const file of manifest.dependencyFiles ?? []) add(file, `file:${file}`);
for (const file of manifest.dependencyChunks ?? []) {
  const boundary = manifest.boundaries.find((item) => item.files.includes(file));
  const boundaryContent = boundary
    ? `module:${boundary.module} entry:client/src/modules/entries/${boundary.entry}.tsx`
    : `file:${file}`;
  add(file, boundaryContent);
}
const bundle = {
  build: { succeeded: true },
  binary: { bytes },
  artifacts,
};
fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
fs.writeFileSync(out, JSON.stringify(bundle, null, 2) + "\n");
console.log(`wrote ${artifacts.length} artifacts (${bytes} bytes) to ${out}`);
