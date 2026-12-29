import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import {
  buildTerminalViewer,
  ENCODER_MARKERS,
  VIEWER_MODULES,
} from "../scripts/terminal-viewer-build.mjs";

const client = fileURLToPath(new URL("../", import.meta.url));

test("excluded Vite bundle removes viewer, surface, viewport and encoder code", async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), "rete-terminal-viewer-excluded-"));
  try {
    const result = await build({
      root: client,
      configFile: false,
      envFile: false,
      publicDir: false,
      cacheDir,
      logLevel: "silent",
      define: { "import.meta.env.VITE_RETE_TERMINAL_VIEWER": JSON.stringify("0") },
      build: {
        write: false,
        minify: false,
        target: "es2023",
        lib: {
          entry: join(client, "src/modules/terminal-viewer-entry.ts"),
          formats: ["es"],
          fileName: "terminal-viewer",
        },
      },
    });
    const outputs = (Array.isArray(result) ? result : [result]).flatMap((output) => output.output);
    const chunks = outputs.filter((item) => item.type === "chunk");
    assert.ok(chunks.length > 0);
    const ids = chunks.flatMap((chunk) => Object.keys(chunk.modules))
      .map((id) => id.replaceAll("\\", "/"));
    for (const module of VIEWER_MODULES) {
      assert.equal(ids.some((id) => id.endsWith("/" + module)), false, module);
    }
    assert.equal(ids.some((id) => id.includes("@xterm")), false);
    const code = chunks.map((chunk) => chunk.code).join("\n");
    for (const marker of ENCODER_MARKERS) {
      assert.equal(code.includes(marker), false, `excluded code still contains ${marker}`);
    }
    assert.doesNotMatch(code, /\\x1b_G/);
    assert.doesNotMatch(code, /\\x1bP0;1;0q/);
    const entry = chunks.find((chunk) => chunk.isEntry);
    assert.ok(entry);
    assert.equal(entry.dynamicImports.length, 0);
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test("opt-in build emits real Kitty and Sixel encoder code without xterm", async () => {
  const root = await mkdtemp(join(tmpdir(), "rete-terminal-viewer-enabled-"));
  try {
    const outDir = join(root, "dist");
    const summary = await buildTerminalViewer({
      enabled: true,
      outDir,
      cacheDir: join(root, "cache"),
    });
    assert.ok(summary.files.length > 0);
    for (const entry of summary.viewerModules) {
      assert.equal(entry.included, true, entry.module);
    }
    assert.ok(summary.dynamicImports > 0);
    assert.deepEqual(summary.encoderMarkers, ENCODER_MARKERS);
    assert.equal(summary.modules.some((id) => id.includes("@xterm")), false);
    const emitted = await Promise.all(summary.files
      .filter((file) => file.endsWith(".js"))
      .map((file) => readFile(join(outDir, file), "utf8")));
    const code = emitted.join("\n");
    for (const marker of ENCODER_MARKERS) assert.ok(code.includes(marker), marker);
    assert.match(code, /\\x1b_G/);
    assert.match(code, /\\x1bP0;1;0q/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("excluded default build path rejects viewer and encoder artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "rete-terminal-viewer-default-"));
  try {
    const summary = await buildTerminalViewer({
      enabled: false,
      outDir: join(root, "dist"),
      cacheDir: join(root, "cache"),
    });
    assert.equal(summary.enabled, false);
    assert.equal(summary.encoderMarkers.length, 0);
    assert.equal(summary.dynamicImports, 0);
    for (const entry of summary.viewerModules) {
      assert.equal(entry.included, false, entry.module);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("output refuses occupied paths and preserves unrelated files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "rete-terminal-preserve-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = await mkdtemp(join(root, "occupied-"));
  const file = join(directory, "terminal-viewer.js");
  await writeFile(file, "unrelated");
  const link = join(root, "alias");
  await symlink(directory, link, "dir");
  for (const outDir of [directory, link, file]) {
    await assert.rejects(buildTerminalViewer({ outDir }), { code: "EEXIST" });
    assert.equal(await readFile(file, "utf8"), "unrelated");
  }
});
