#!/usr/bin/env node
// Real Vite build path for the opt-in terminal viewer module.
//
// Usage:
//   node client/scripts/terminal-viewer-build.mjs [--enabled] [--out DIR]
//
// The default build keeps the opt-in flag off and fails if any output still
// carries viewer or Kitty/Sixel encoder code. --enabled builds the opt-in
// graph and fails if the viewer or encoder code is missing.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";

const clientDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entryFile = join(clientDir, "src/modules/terminal-viewer-entry.ts");

export const VIEWER_MODULES = [
  "src/modules/entries/terminal-viewer.ts",
  "src/lib/terminal-surface.ts",
  "src/lib/terminal-graphics.ts",
  "src/lib/terminal-viewport.ts",
];

// Distinctive emitted protocol headers and encoder exports. These must appear
// in an enabled bundle and must be absent from an excluded one.
export const ENCODER_MARKERS = [
  "a=T,t=d,f=24",
  "P0;1;0q",
  "encodeTerminalFrame",
];

const normalize = (id) => id.replaceAll("\\", "/");
const moduleIds = (chunk) => chunk.moduleIds ?? Object.keys(chunk.modules ?? {});

export async function buildTerminalViewer({
  enabled = false,
  outDir = join(clientDir, "dist/terminal-viewer"),
  cacheDir,
} = {}) {
  outDir = resolve(clientDir, outDir);
  await mkdir(dirname(outDir), { recursive: true });
  await mkdir(outDir, { mode: 0o700 });
  const temporaryCache = !cacheDir;
  const cache = cacheDir ?? await mkdtemp(join(tmpdir(), "rete-terminal-viewer-cache-"));
  try {
    const result = await build({
      root: clientDir,
      configFile: false,
      envFile: false,
      publicDir: false,
      cacheDir: cache,
      logLevel: "silent",
      define: { "import.meta.env.VITE_RETE_TERMINAL_VIEWER": JSON.stringify(enabled ? "1" : "0") },
      build: {
        write: true,
        outDir,
        emptyOutDir: false,
        minify: false,
        target: "es2023",
        lib: { entry: entryFile, formats: ["es"], fileName: "terminal-viewer" },
      },
    });
    const outputs = (Array.isArray(result) ? result : [result]).flatMap((output) => {
      if (!output || typeof output !== "object" || !("output" in output)) {
        throw new Error("Expected Vite build output");
      }
      return output.output;
    });
    const chunks = outputs.filter((item) => item.type === "chunk");
    const modules = [...new Set(chunks.flatMap((chunk) => moduleIds(chunk).map(normalize)))].sort();
    const code = chunks.map((chunk) => chunk.code).join("\n");
    const files = outputs.map((item) => item.fileName).sort();
    const encoderMarkers = ENCODER_MARKERS.filter((marker) => code.includes(marker));
    const included = VIEWER_MODULES.map((module) => modules.some((id) => id.endsWith("/" + module)));
    const entry = chunks.find((chunk) => chunk.isEntry);
    const dynamicImports = entry ? entry.dynamicImports.length : 0;

    if (!enabled) {
      for (const module of VIEWER_MODULES) {
        if (modules.some((id) => id.endsWith("/" + module))) {
          throw new Error(`excluded build still contains ${module}`);
        }
      }
      if (encoderMarkers.length > 0) {
        throw new Error(`excluded build still contains encoder code: ${encoderMarkers.join(", ")}`);
      }
      if (dynamicImports !== 0) {
        throw new Error("excluded build still emits a viewer dynamic import");
      }
    } else {
      if (included.some((present) => !present)) {
        throw new Error(`enabled build is missing viewer sources: ${JSON.stringify(VIEWER_MODULES)}`);
      }
      if (encoderMarkers.length !== ENCODER_MARKERS.length) {
        throw new Error(`enabled build is missing encoder code: found ${JSON.stringify(encoderMarkers)}`);
      }
      if (dynamicImports === 0) {
        throw new Error("enabled build is missing the viewer dynamic import");
      }
    }
    return {
      enabled,
      outDir,
      files,
      modules,
      viewerModules: VIEWER_MODULES.map((module, index) => ({ module, included: included[index] })),
      dynamicImports,
      encoderMarkers,
    };
  } finally {
    if (temporaryCache) await rm(cache, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const enabled = args.includes("--enabled");
  const outIndex = args.indexOf("--out");
  const outDir = outIndex === -1 ? undefined : args[outIndex + 1];
  try {
    if (outIndex !== -1 && (!outDir || outDir.startsWith("--"))) throw new Error("--out requires a directory");
    const summary = await buildTerminalViewer({ enabled, ...(outDir ? { outDir } : {}) });
    process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
  } catch (error) {
    process.stderr.write(`terminal viewer build failed: ${error instanceof Error ? error.message : error}\n`);
    process.exitCode = 1;
  }
}
