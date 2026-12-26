// M0-25: per-module lazy route/chunk boundaries and test-no-terminal exclusion.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  MODULE_ROUTE_CATALOG,
  MODULE_ROUTE_DENOMINATOR,
  catalogProblems,
  moduleRouteSpec,
} from "../src/modules/route-catalog.ts";
import {
  PILOT_TEST_BUILDS,
  activeRouteSpecs,
  excludedModuleIds,
  excludedRouteModuleIds,
  parseBuildSelection,
  pilotTestBuild,
} from "../src/modules/build-profile.ts";
import { APP_REGISTRY, REGISTRY, registryEntry } from "../src/generated/moduleRegistry.ts";

const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(clientDir, "..");
const viteBin = path.join(clientDir, "node_modules/vite/bin/vite.js");

function build(outDir: string, feature?: string, profile?: string, desktop = false): void {
  const env = { ...process.env };
  for (const prefix of ["RETE_", "AIRHAND_"]) {
    for (const name of [
      "FEATURES",
      "TEST_NO_TERMINAL",
      "TEST_NO_MIC",
      "EXCLUDE_MODULES",
      "PROFILE",
      "BUILD_PROFILE",
    ]) {
      delete env[`${prefix}${name}`];
    }
  }
  if (desktop) env.TAURI_ENV_PLATFORM = "macos";
  else delete env.TAURI_ENV_PLATFORM;
  if (feature) env.RETE_FEATURES = feature;
  if (profile) env.RETE_PROFILE = profile;
  execFileSync(process.execPath, [viteBin, "build", "--outDir", outDir, "--emptyOutDir"], {
    cwd: clientDir,
    env,
    stdio: "pipe",
  });
}

function readManifest(outDir: string) {
  return JSON.parse(fs.readFileSync(path.join(outDir, "module-chunks.json"), "utf8"));
}

function allTextFiles(outDir: string): { name: string; text: string }[] {
  const out: { name: string; text: string }[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(js|css|html|json)$/.test(entry.name)) {
        out.push({ name: path.relative(outDir, full), text: fs.readFileSync(full, "utf8") });
      }
    }
  };
  walk(outDir);
  return out;
}

function harnessViolations(
  bundle: unknown,
  cellId = "test-no-terminal-macos",
): { type: string; kind?: string; name?: string; owners?: string[] }[] {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rete-m0-25-bundle-"));
  const bundlePath = path.join(tmp, "bundle.json");
  fs.writeFileSync(bundlePath, JSON.stringify(bundle));
  const script = `
import json, sys
sys.path.insert(0, sys.argv[1])
import m0_17_harness as h
oracle = h.load_oracle(h.default_oracle())
cell = next(c for c in oracle["cells"] if c["id"] == sys.argv[3])
manifests = h.load_manifests(h.default_manifests())
tokens = h.build_token_index(manifests)
bundle = json.load(open(sys.argv[2], encoding="utf-8"))
result = h.inspect_bundle(cell, bundle, manifests, tokens)
print(json.dumps(result["violations"]))
`;
  try {
    const stdout = execFileSync("python3", ["-B", "-c", script, path.join(repoRoot, "crates/rete-module/scripts"), bundlePath, cellId], {
      encoding: "utf8",
    });
    return JSON.parse(stdout);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function boundaryBundle(outDir: string, manifest: ReturnType<typeof readManifest>) {
  const artifacts: { kind: string; name: string; content: string }[] = [];
  for (const boundary of manifest.boundaries) {
    if (!boundary.present) continue;
    for (const file of boundary.files) {
      artifacts.push({
        kind: "chunk",
        name: file,
        content: `module:${boundary.module} entry:client/src/modules/entries/${boundary.entry}.tsx`,
      });
    }
  }
  return { build: { succeeded: true }, binary: { bytes: 1 }, artifacts };
}

test("route catalog covers the 10 denominator modules and matches the generated registry", () => {
  assert.deepEqual([...MODULE_ROUTE_DENOMINATOR], [
    "terminal",
    "media.mic",
    "media.camera",
    "files.manager",
    "net.port-forward",
    "session.recording",
    "clipboard.text-image",
    "clipboard.files",
    "app.remote",
    "display.extension",
  ]);
  assert.deepEqual(catalogProblems(), []);
  assert.equal(MODULE_ROUTE_CATALOG.length, 10);
  assert.ok(Object.isFrozen(MODULE_ROUTE_CATALOG));
  for (const spec of MODULE_ROUTE_CATALOG) {
    assert.ok(Object.isFrozen(spec));
    const manifest = registryEntry(spec.module);
    assert.equal(manifest.id, spec.module);
    assert.equal(manifest.kind, "Optional");
    assert.ok(REGISTRY.some((m) => m.id === spec.module));
    assert.ok(APP_REGISTRY.includes(spec.module));
    assert.equal(moduleRouteSpec(spec.module), spec);
    const entryPath = path.join(clientDir, "src/modules/entries", `${spec.entry}.tsx`);
    assert.ok(fs.existsSync(entryPath), `missing route entry ${entryPath}`);
    assert.match(fs.readFileSync(entryPath, "utf8"), new RegExp(`moduleId = "${spec.module.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
  }
});

const PROFILE_FULL_ROUTES = [
  "terminal",
  "media.mic",
  "media.camera",
  "clipboard.text-image",
  "clipboard.files",
  "app.remote",
  "display.extension",
];

test("build profile exclusions follow the M0-17 test feature names", () => {
  const full = parseBuildSelection({});
  assert.deepEqual(excludedModuleIds(full), []);
  assert.deepEqual(activeRouteSpecs(full).map((spec) => spec.module), PROFILE_FULL_ROUTES);

  const noTerminal = parseBuildSelection({ RETE_TEST_NO_TERMINAL: "1" });
  assert.deepEqual(excludedRouteModuleIds(noTerminal), ["terminal"]);
  assert.deepEqual(
    activeRouteSpecs(noTerminal).map((spec) => spec.module),
    PROFILE_FULL_ROUTES.filter((module) => module !== "terminal"),
  );
  assert.ok(!activeRouteSpecs(noTerminal).some((spec) => spec.module === "terminal"));

  const noMic = parseBuildSelection({ RETE_FEATURES: "profile-full,test-no-mic" });
  assert.deepEqual(excludedRouteModuleIds(noMic), ["media.mic"]);
  assert.deepEqual(
    activeRouteSpecs(noMic).map((spec) => spec.module),
    PROFILE_FULL_ROUTES.filter((module) => module !== "media.mic"),
  );

  const controller = parseBuildSelection({ RETE_PROFILE: "controller" });
  assert.deepEqual(activeRouteSpecs(controller).map((spec) => spec.module), PROFILE_FULL_ROUTES);
  const agent = parseBuildSelection({ RETE_PROFILE: "agent" });
  assert.deepEqual(activeRouteSpecs(agent).map((spec) => spec.module), ["terminal"]);
  const relay = parseBuildSelection({ RETE_PROFILE: "relay" });
  assert.deepEqual(activeRouteSpecs(relay), []);
  assert.throws(() => activeRouteSpecs(parseBuildSelection({ RETE_PROFILE: "bogus" })));

  assert.throws(() => excludedModuleIds(parseBuildSelection({ RETE_EXCLUDE_MODULES: "not.a.module" })));
});

test("build selection env dual-read prefers RETE_* and accepts legacy AIRHAND_*", () => {
  // old-only
  assert.equal(parseBuildSelection({ AIRHAND_PROFILE: "controller" }).profile, "controller");
  assert.deepEqual(excludedModuleIds(parseBuildSelection({ AIRHAND_TEST_NO_TERMINAL: "1" })), ["terminal"]);
  // new-only
  assert.equal(parseBuildSelection({ RETE_PROFILE: "controller" }).profile, "controller");
  assert.deepEqual(excludedModuleIds(parseBuildSelection({ RETE_TEST_NO_MIC: "1" })), ["media.mic"]);
  // both: new wins
  assert.equal(
    parseBuildSelection({ RETE_PROFILE: "agent", AIRHAND_PROFILE: "controller" }).profile,
    "agent",
  );
  assert.deepEqual(
    excludedModuleIds(parseBuildSelection({ RETE_FEATURES: "test-no-mic", AIRHAND_FEATURES: "test-no-terminal" })),
    ["media.mic"],
  );
  // unset
  assert.equal(parseBuildSelection({}).profile, "full");
  assert.deepEqual(parseBuildSelection({}).features, []);
  assert.deepEqual(parseBuildSelection({}).excludeModules, []);
});

test("profile route filtering matches the frozen M0-17 oracle for every build cell", () => {
  const oracle = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "crates/rete-module/seeds/profile_matrix.json"), "utf8"),
  );
  const routeIds = new Set<string>(MODULE_ROUTE_DENOMINATOR);
  for (const cell of oracle.cells) {
    if (cell.group !== "build") continue;
    const expected = Object.keys(
      Object.fromEntries(
        cell.expected_units
          .map(([module]: [string, string]) => module)
          .filter((module: string) => routeIds.has(module))
          .map((module: string) => [module, true]),
      ),
    );
    const selection = parseBuildSelection({
      RETE_PROFILE: cell.profile,
      RETE_FEATURES: cell.exclusion ?? "",
    });
    assert.deepEqual(
      activeRouteSpecs(selection).map((spec) => spec.module).sort(),
      [...expected].sort(),
      cell.id,
    );
  }
});

test("profile builds emit only profile-selected lazy chunk boundaries", () => {
  for (const [profile, expected] of [["controller", PROFILE_FULL_ROUTES], ["agent", ["terminal"]]] as const) {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), `rete-${profile}-`));
    try {
      build(outDir, undefined, profile);
      const manifest = readManifest(outDir);
      assert.equal(manifest.profile, profile);
      assert.deepEqual(manifest.profileRouteModules, expected);
      const present = manifest.boundaries.filter((boundary: any) => boundary.present).map((boundary: any) => boundary.module);
      assert.deepEqual([...present].sort(), [...expected].sort());
      for (const boundary of manifest.boundaries) {
        if (!expected.includes(boundary.module)) {
          assert.equal(boundary.present, false, `${profile} leaked pre-entry route ${boundary.module}`);
          assert.deepEqual(boundary.files, []);
        }
      }
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }
});

test("agent profile bundles only the headless entry and its selected terminal boundary", () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "rete-agent-headless-"));
  try {
    build(outDir, undefined, "agent");
    const manifest = readManifest(outDir);
    const sources = new Set(manifest.chunkSources.flatMap((chunk: any) => chunk.sources));
    assert.deepEqual([...sources].sort(), [
      "client/src/modules/agent-entry.ts",
      "client/src/modules/entries/terminal-agent.tsx",
    ]);
    const terminal = manifest.boundaries.find((boundary: any) => boundary.module === "terminal");
    assert.equal(terminal.present, true);
    assert.equal(terminal.entry, "terminal-agent");
    assert.ok(terminal.files.some((file: string) => file.endsWith(".js")));
    assert.equal(manifest.boundaries.filter((boundary: any) => boundary.present).length, 1);
    assert.ok(!sources.has("client/src/App.tsx"));
    assert.ok(!sources.has("client/src/lib/riv.ts"));
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("full build emits only profile-selected lazy chunk boundaries", () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "rete-full-"));
  try {
    build(outDir);
    const manifest = readManifest(outDir);
    assert.deepEqual(manifest.excludedRouteModules, []);
    assert.equal(manifest.boundaries.length, 10);
    const chunkFiles = new Set<string>();
    for (const boundary of manifest.boundaries) {
      if (!PROFILE_FULL_ROUTES.includes(boundary.module)) {
        assert.equal(boundary.present, false, `${boundary.module} is a pre-entry route`);
        assert.deepEqual(boundary.files, []);
        continue;
      }
      assert.equal(boundary.present, true, boundary.module);
      const js = boundary.files.filter((file: string) => file.endsWith(".js"));
      assert.ok(js.length >= 1, `${boundary.module} has no JS chunk`);
      for (const file of js) {
        assert.ok(fs.existsSync(path.join(outDir, file)), `${boundary.module} chunk missing: ${file}`);
        assert.ok(!chunkFiles.has(file), `chunk file shared by two boundaries: ${file}`);
        chunkFiles.add(file);
      }
    }
    const terminal = manifest.boundaries.find((b: any) => b.module === "terminal");
    const terminalCode = terminal.files
      .filter((f: string) => f.endsWith(".js"))
      .map((f: string) => fs.readFileSync(path.join(outDir, f), "utf8"))
      .join("\n");
    assert.match(terminalCode, /xterm/i, "terminal chunk must own xterm");
    assert.ok(manifest.dependencyChunks.includes(terminal.files.find((f: string) => f.endsWith(".js"))));

    const fullText = allTextFiles(outDir).map((file) => file.text).join("\n");
    for (const [feature, target] of Object.entries(PILOT_TEST_BUILDS)) {
      for (const value of target.exclusive.strings) {
        assert.ok(fullText.includes(value), `full build should contain ${feature} string ${value}`);
      }
    }
    const violations = harnessViolations(boundaryBundle(outDir, manifest));
    assert.ok(
      violations.some((v) => v.type === "excluded_artifact" && v.owners?.includes("terminal")),
      `M0-17 harness should flag the full-build terminal chunk in test-no-terminal: ${JSON.stringify(violations)}`,
    );
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("desktop builds exclude console.web web-only modules while the web build keeps them", () => {
  const webOnly = ["client/src/components/WebUnsupported.tsx", "client/src/lib/backend/web.ts"];
  const desktopCells: [string, string | undefined][] = [
    ["full", undefined],
    ["controller", undefined],
    ["agent", undefined],
    ["full", "test-no-terminal"],
    ["full", "test-no-mic"],
  ];
  for (const [profile, feature] of desktopCells) {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), `rete-desktop-${profile}-${feature ?? "plain"}-`));
    try {
      build(outDir, feature, profile, true);
      const manifest = readManifest(outDir);
      const sources = new Set<string>(manifest.chunkSources.flatMap((chunk: any) => chunk.sources));
      for (const file of webOnly) {
        assert.ok(
          !sources.has(file),
          `desktop ${profile}${feature ? ` ${feature}` : ""} leaked console.web-owned ${file}`,
        );
      }
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }
  const webOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "rete-web-console-"));
  try {
    build(webOutDir, undefined, "full", false);
    const manifest = readManifest(webOutDir);
    const sources = new Set<string>(manifest.chunkSources.flatMap((chunk: any) => chunk.sources));
    for (const file of webOnly) {
      assert.ok(sources.has(file), `web console build omitted ${file}`);
    }
  } finally {
    fs.rmSync(webOutDir, { recursive: true, force: true });
  }
});

test("frontend bundle exporter emits every dist file including shared chunks and chunk sources", () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "rete-bundle-all-"));
  try {
    build(outDir, "test-no-terminal");
    const manifest = readManifest(outDir);
    const outFile = path.join(outDir, "frontend-bundle.json");
    execFileSync(
      process.execPath,
      [path.join(clientDir, "scripts/m0-17-frontend-bundle.mjs"), "--dist", outDir, "--out", outFile],
      { cwd: clientDir, stdio: "pipe" },
    );
    const bundle = JSON.parse(fs.readFileSync(outFile, "utf8"));
    const names = new Set(bundle.artifacts.map((artifact: any) => artifact.name));
    for (const file of manifest.files) {
      assert.ok(names.has(file), `frontend bundle omitted emitted file ${file}`);
    }
    const sharedFile = manifest.files.find((file: string) => /index-[^/]+\.js$/.test(file));
    assert.ok(sharedFile, "shared index chunk missing");
    const sharedArtifact = bundle.artifacts.find((artifact: any) => artifact.name === sharedFile);
    assert.equal(sharedArtifact.content, `file:${sharedFile}`);
    assert.ok(Array.isArray(manifest.chunkSources));
    const sharedSources = manifest.chunkSources.find((entry: any) => entry.file === sharedFile);
    assert.ok(sharedSources && sharedSources.sources.some((source: string) => source.startsWith("client/src/")));
    assert.ok(
      !manifest.chunkSources.some((entry: any) =>
        entry.sources.some((source: string) => /TerminalView|LocalTerminals|lib\/terminal\.ts|term-text/.test(source)),
      ),
      "test-no-terminal bundle exposes terminal source paths",
    );
    const micBoundary = manifest.boundaries.find((boundary: any) => boundary.module === "media.mic");
    assert.ok(micBoundary.present);
    const micArtifact = bundle.artifacts.find((artifact: any) => artifact.name === micBoundary.files[0]);
    assert.match(micArtifact.content, /module:media\.mic/);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("test-no-terminal build has no xterm chunk or terminal module code and M0-17 harness sees none", () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "rete-no-terminal-"));
  try {
    build(outDir, "test-no-terminal");
    const manifest = readManifest(outDir);
    assert.deepEqual(manifest.excludedModules, ["terminal"]);
    assert.deepEqual(manifest.excludedRouteModules, ["terminal"]);
    assert.equal(manifest.boundaries.length, 10);
    const terminal = manifest.boundaries.find((b: any) => b.module === "terminal");
    assert.equal(terminal.present, false);
    assert.deepEqual(terminal.files, []);
    const active = manifest.boundaries.filter((b: any) => b.present);
    assert.equal(active.length, 6);
    assert.deepEqual(
      active.map((boundary: any) => boundary.module).sort(),
      PROFILE_FULL_ROUTES.filter((module) => module !== "terminal").sort(),
    );
    for (const boundary of active) {
      assert.ok(boundary.files.some((file: string) => file.endsWith(".js")), `${boundary.module} has no JS chunk`);
    }
    assert.deepEqual(manifest.dependencyFiles, []);
    assert.deepEqual(manifest.dependencyChunks, []);

    const files = allTextFiles(outDir);
    const terminalTarget = pilotTestBuild("test-no-terminal");
    for (const file of files) {
      for (const value of terminalTarget.exclusive.strings) {
        assert.ok(!file.text.includes(value), `test-no-terminal emitted ${value} in ${file.name}`);
      }
    }
    assert.equal(files.filter((f) => /xterm/i.test(f.text)).length, 0, "test-no-terminal emitted xterm text");
    assert.equal(files.filter((f) => /@xterm|term-stage-host|data-terminal-host/.test(f.text)).length, 0, "test-no-terminal emitted terminal module code");

    const violations = harnessViolations(boundaryBundle(outDir, manifest));
    assert.equal(
      violations.filter((v) => v.owners?.includes("terminal")).length,
      0,
      `M0-17 harness still sees terminal artifacts: ${JSON.stringify(violations)}`,
    );
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("pilot target list finalizes both test builds and matches the M0-17 oracle", () => {
  assert.deepEqual(Object.keys(PILOT_TEST_BUILDS).sort(), ["test-no-mic", "test-no-terminal"]);
  const terminal = pilotTestBuild("test-no-terminal");
  assert.equal(terminal.module, "terminal");
  assert.deepEqual(terminal.excluded_units, [
    ["terminal", "Host"],
    ["terminal", "Controller"],
  ]);
  assert.deepEqual(terminal.frontend.excluded_route_modules, ["terminal"]);
  assert.deepEqual(terminal.cargo.features, ["profile-full", "test-no-terminal"]);
  assert.ok(terminal.exclusive.chunks.includes("xterm"));
  assert.ok(terminal.exclusive.code_paths.includes("client/src-tauri/src/host/terminal/"));
  assert.deepEqual(terminal.exclusive.permissions, []);
  assert.deepEqual(terminal.m1_deferred.commands, ["read_terminal"]);
  assert.deepEqual(terminal.m1_deferred.config_keys, ["remote_terminal", "terminal_shell"]);

  const mic = pilotTestBuild("test-no-mic");
  assert.equal(mic.module, "media.mic");
  assert.deepEqual(mic.excluded_units, [
    ["media.mic", "Host"],
    ["media.mic", "Controller"],
  ]);
  assert.deepEqual(mic.frontend.excluded_route_modules, ["media.mic"]);
  assert.deepEqual(mic.cargo.features, ["profile-full", "test-no-mic"]);
  assert.ok(mic.exclusive.code_paths.includes("client/src/lib/mic-encoder.ts"));
  assert.deepEqual(mic.exclusive.permissions, []);
  assert.deepEqual(mic.exclusive.strings, ["data-mic-surface", "rete-mic"]);
  assert.deepEqual(mic.m1_deferred.commands, []);
  assert.ok(mic.shared_retained.modules.includes("media.opus"));
  assert.ok(mic.shared_retained.modules.includes("usb.dock"));
  assert.ok(mic.shared_retained.permissions?.some((item) => item.permission === "Microphone"));

  const oracle = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "crates/rete-module/seeds/profile_matrix.json"), "utf8"),
  );
  for (const [feature, target] of Object.entries(PILOT_TEST_BUILDS)) {
    for (const platform of ["windows", "macos", "linux"]) {
      const cell = oracle.cells.find((item: any) => item.id === `${feature}-${platform}`);
      assert.ok(cell, `missing oracle cell ${feature}-${platform}`);
      assert.equal(cell.strength, "gate");
      assert.deepEqual(cell.excluded_units, target.excluded_units);
      assert.deepEqual(cell.build_definition.features, target.cargo.features);
      assert.equal(cell.build_definition.no_default_features, true);
      assert.equal(cell.build_definition.cargo_workspace, target.cargo.workspace);
    }
  }
});

test("test-no-mic build drops mic-only chunks and encoder code but retains shared opus", () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "rete-no-mic-"));
  try {
    build(outDir, "test-no-mic");
    const manifest = readManifest(outDir);
    assert.deepEqual(manifest.excludedModules, ["media.mic"]);
    assert.deepEqual(manifest.excludedRouteModules, ["media.mic"]);
    assert.deepEqual(manifest.pilotFeatures, [{ feature: "test-no-mic", module: "media.mic" }]);
    const mic = manifest.boundaries.find((b: any) => b.module === "media.mic");
    assert.equal(mic.present, false);
    assert.deepEqual(mic.files, []);
    assert.equal(manifest.boundaries.filter((b: any) => b.present).length, 6);

    const target = pilotTestBuild("test-no-mic");
    for (const pattern of target.exclusive.file_patterns ?? []) {
      assert.equal(
        manifest.files.filter((name: string) => name.toLowerCase().includes(pattern)).length,
        0,
        `test-no-mic emitted excluded file matching ${pattern}`,
      );
    }
    const textFiles = allTextFiles(outDir);
    for (const file of textFiles) {
      for (const value of target.exclusive.strings) {
        assert.ok(!file.text.includes(value), `test-no-mic emitted ${value} in ${file.name}`);
      }
    }
    const assets = manifest.files.filter((name: string) => name.endsWith(".js"));
    const emitted = assets.map((name: string) => fs.readFileSync(path.join(outDir, name), "utf8")).join("\n");
    assert.match(emitted, /opus/i, "shared media.opus dependency must remain in test-no-mic");
    const worker = assets.find((name: string) => /console-worker/.test(name));
    assert.ok(worker, "worker chunk missing");
    const workerCode = fs.readFileSync(path.join(outDir, worker), "utf8");
    assert.ok(!/AudioEncoder/.test(workerCode), "test-no-mic worker still carries the mic encoder");
    assert.ok(workerCode.length > 0);
    assert.ok(manifest.boundaries.find((b: any) => b.module === "media.camera").present);
    assert.ok(manifest.boundaries.find((b: any) => b.module === "media.mic").present === false);

    const violations = harnessViolations(boundaryBundle(outDir, manifest), "test-no-mic-macos");
    assert.equal(violations.filter((v) => v.owners?.includes("media.mic")).length, 0);

    const fullDir = fs.mkdtempSync(path.join(os.tmpdir(), "rete-full-ref-"));
    try {
      build(fullDir);
      const fullManifest = readManifest(fullDir);
      const fullViolations = harnessViolations(boundaryBundle(fullDir, fullManifest), "test-no-mic-macos");
      assert.ok(
        fullViolations.some((v) => v.type === "excluded_artifact" && v.owners?.includes("media.mic")),
        `M0-17 harness should flag the full-build mic chunk in test-no-mic: ${JSON.stringify(fullViolations)}`,
      );
      const fullText = allTextFiles(fullDir).map((file) => file.text).join("\n");
      for (const value of target.exclusive.strings) {
        assert.ok(fullText.includes(value), `full build should contain exclusive string ${value}`);
      }
    } finally {
      fs.rmSync(fullDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("clipboard.files keeps its lazy chunk boundary without a dedicated M0-17 test build", () => {
  const spec = moduleRouteSpec("clipboard.files");
  assert.deepEqual(spec, {
    module: "clipboard.files",
    chunk: "module-clipboard-files",
    entry: "clipboard-files",
  });
  for (const selection of [
    parseBuildSelection({}),
    parseBuildSelection({ RETE_PROFILE: "controller" }),
    parseBuildSelection({ RETE_FEATURES: "profile-full,test-no-terminal" }),
    parseBuildSelection({ RETE_FEATURES: "profile-full,test-no-mic" }),
  ]) {
    assert.ok(activeRouteSpecs(selection).some((item) => item.module === "clipboard.files"));
  }
  const agent = parseBuildSelection({ RETE_PROFILE: "agent" });
  assert.deepEqual(activeRouteSpecs(agent).map((item) => item.module), ["terminal"]);
  assert.ok(!activeRouteSpecs(agent).some((item) => item.module === "clipboard.files"));
  assert.deepEqual(Object.keys(PILOT_TEST_BUILDS).sort(), ["test-no-mic", "test-no-terminal"]);
  const oracle = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "crates/rete-module/seeds/profile_matrix.json"), "utf8"),
  );
  assert.ok(!oracle.cells.some((cell: any) => String(cell.id).includes("clipboard")));
});
