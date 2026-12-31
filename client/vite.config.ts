import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { appLockLimit, validateAppLockCandidate } from "./src/lib/appLockBuild.ts";
import { parseManagedQuality } from "./src/lib/managed-quality.ts";
import { otpBuild } from "./src/lib/otpBuild.ts";
import {
  activeRouteSpecs,
  excludedModuleIds,
  excludedRouteModuleIds,
  parseBuildSelection,
  pilotTestBuild,
  profileRouteModuleIds,
} from "./src/modules/build-profile.ts";
import { MODULE_ROUTE_CATALOG } from "./src/modules/route-catalog.ts";
import { buildBrandingForVite, readBuildEnv } from "./scripts/white-label.mjs";

// Tauri's build hook sets TAURI_ENV_PLATFORM. Desktop builds must not carry
// console.web-owned frontend modules (platforms.local = ["Web"]); the web
// console build leaves this unset and keeps the real web backend/UI.
const desktop = !!process.env.TAURI_ENV_PLATFORM;
// Opt-in web portals build: VITE_RETE_PORTALS=1 adds the support and customer
// entry pages on the web target only. Default web and desktop builds keep the
// single index.html entry and all existing module gates untouched.
const portalInputs =
  !desktop && process.env.VITE_RETE_PORTALS === "1"
    ? {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        support: fileURLToPath(new URL("./support/index.html", import.meta.url)),
        customer: fileURLToPath(new URL("./customer/index.html", import.meta.url)),
      }
    : null;
const captureProfile = parseBuildSelection(process.env).profile;
const regionCaptureIncluded = (captureProfile === "full" || captureProfile === "controller") &&
  (process.env.VITE_RETE_REGION_CAPTURE === "1" || process.env.VITE_RETE_LOCAL_CAPTURE === "1");

const otpMode = process.env.RETE_OTP_MODULE;
const otpSelection = otpMode === "1" ? parseBuildSelection(process.env) : null;
const appLockIdleSeconds = process.env.RETE_APP_LOCK_IDLE_SECONDS;
const appLockSelection = appLockIdleSeconds === undefined ? null : otpSelection ?? parseBuildSelection(process.env);
const policyPlatform = process.env.TAURI_ENV_PLATFORM === "darwin" ? "macos" : process.env.TAURI_ENV_PLATFORM;
const appLockMs = appLockLimit(
  appLockIdleSeconds,
  policyPlatform,
  appLockSelection?.profile ?? null,
  otpSelection?.excludeModules ?? (appLockSelection ? excludedModuleIds(appLockSelection) : []),
  process.env.RETE_APP_LOCK_MODULE,
);
if (appLockMs !== null) {
  try {
    const seed = new URL("../crates/rete-module/seeds/ux-candidates.json", import.meta.url);
    validateAppLockCandidate(JSON.parse(readFileSync(seed, "utf8")));
  } catch {
    throw new Error("Invalid or unavailable ui.app-lock candidate seed");
  }
}

const otpPolicy = otpBuild(
  otpMode,
  process.env.RETE_OTP_REGISTRATION,
  policyPlatform,
  otpSelection?.profile ?? null,
  appLockMs,
  otpSelection?.excludeModules ?? [],
);

const managedQuality = parseManagedQuality(process.env.RETE_MANAGED_QUALITY);
if (managedQuality !== null) {
  if (process.env.VITE_RETE_PROFILES !== "1") {
    throw new Error("RETE_MANAGED_QUALITY requires VITE_RETE_PROFILES=1");
  }
  const { profile, excludeModules } = parseBuildSelection(process.env);
  if (profile !== "full" && profile !== "controller") {
    throw new Error("RETE_MANAGED_QUALITY requires the full or controller build profile");
  }
  const uiModule = desktop ? "core.ui-shell" : "console.web";
  if (excludeModules.includes("core.controller") || excludeModules.includes(uiModule)) {
    throw new Error(`RETE_MANAGED_QUALITY requires core.controller and ${uiModule}`);
  }
}

// White-label builds emit one validated plan before Vite runs. Base builds
// leave the plan unset and keep the base branding fallback.
const whiteLabelPlanPath = readBuildEnv(process.env, "WHITE_LABEL_PLAN");
const whiteLabelBranding = whiteLabelPlanPath
  ? buildBrandingForVite(
      JSON.parse(readFileSync(whiteLabelPlanPath, "utf8")),
      readBuildEnv(process.env, "WHITE_LABEL_ASSETS_DIR") ?? path.join(path.dirname(whiteLabelPlanPath), "assets"),
    )
  : null;

// Vite ids use forward slashes while Windows file URLs need fileURLToPath;
// compare canonicalized paths so desktop stub resolution works on every OS.
const slashPath = (value: string): string => value.split("?")[0].replaceAll("\\", "/");
const canonicalPath = (value: string): string =>
  process.platform === "win32" ? slashPath(value).toLowerCase() : slashPath(value);
const sourceFile = (relative: string): string =>
  canonicalPath(fileURLToPath(new URL(relative, import.meta.url)));

// M0-25: generated module route table and chunk boundary verification.
// The virtual module only references active entry files, so excluded test
// builds never import the excluded module's dynamic chunk.
function reteModuleRoutes() {
  const selection = parseBuildSelection(process.env);
  const active = activeRouteSpecs(selection);
  const excludedRoutes = excludedRouteModuleIds(selection);
  const excludedModules = excludedModuleIds(selection);
  const excludedTargets = selection.features
    .filter((feature) => feature.startsWith("test-no-"))
    .map((feature) => ({ feature, target: pilotTestBuild(feature) }));
  const virtualId = "virtual:rete-module-routes";
  const resolvedId = "\0" + virtualId;
  const encoderId = "virtual:rete-mic-encoder";
  const encoderResolvedId = "\0" + encoderId;
  const micExcluded = excludedModules.includes("media.mic");
  const encoderFile = sourceFile("./src/lib/mic-encoder.ts");
  const webBackendStubId = "virtual:rete-desktop-web-backend";
  const webBackendStubResolvedId = "\0" + webBackendStubId;
  const webUnsupportedStubId = "virtual:rete-desktop-web-unsupported";
  const webUnsupportedStubResolvedId = "\0" + webUnsupportedStubId;
  const webBackendFile = sourceFile("./src/lib/backend/web.ts");
  const webUnsupportedFile = sourceFile("./src/components/WebUnsupported.tsx");
  const entrySuffix = (entry: string) => `/src/modules/entries/${entry}.tsx`;
  const repoRelative = (id: string): string => {
    const marker = "/client/";
    const at = id.lastIndexOf(marker);
    return at === -1 ? id : id.slice(at + 1);
  };
  const chunkMatchesCodePaths = (chunk: any, target: ReturnType<typeof pilotTestBuild>): string[] => {
    const ids: string[] = Array.isArray(chunk.moduleIds) ? chunk.moduleIds : [];
    const paths = target.exclusive.code_paths.filter((path) => path.startsWith("client/"));
    return ids.filter((id) => {
      const rel = repoRelative(id);
      return paths.some((path) => rel === path || rel.startsWith(path));
    });
  };
  return {
    name: "rete-module-routes",
    enforce: "pre",
    async resolveId(id: string, importer: string | undefined, options: { skipSelf?: boolean }) {
      if (id === virtualId) return resolvedId;
      if (id === encoderId) return encoderResolvedId;
      if (desktop) {
        if (id === webBackendStubId || id === webBackendStubResolvedId) return webBackendStubResolvedId;
        if (id === webUnsupportedStubId || id === webUnsupportedStubResolvedId) return webUnsupportedStubResolvedId;
        const canonicalId = canonicalPath(id);
        const isWebBackendImport =
          id === "./backend/web" || id === "./backend/web.ts" || canonicalId === webBackendFile;
        const isWebUnsupportedImport =
          id === "./components/WebUnsupported" ||
          id === "./components/WebUnsupported.tsx" ||
          canonicalId === webUnsupportedFile;
        if (
          (isWebBackendImport || isWebUnsupportedImport) &&
          (importer || canonicalId === webBackendFile || canonicalId === webUnsupportedFile)
        ) {
          if (canonicalId === webBackendFile) return webBackendStubResolvedId;
          if (canonicalId === webUnsupportedFile) return webUnsupportedStubResolvedId;
          const resolved = await this.resolve(id, importer, { ...options, skipSelf: true });
          if (resolved && canonicalPath(resolved.id) === webBackendFile) return webBackendStubResolvedId;
          if (resolved && canonicalPath(resolved.id) === webUnsupportedFile) return webUnsupportedStubResolvedId;
        }
      }
      return null;
    },
    transformIndexHtml: {
      order: "pre" as const,
      handler(html: string) {
        // The agent profile is headless: its bundle entry links the profile route
        // runtime instead of mounting the controller UI shell.
        if (selection.profile !== "agent") return html;
        return html.replace("/src/main.tsx", "/src/modules/agent-entry.ts");
      },
    },
    load(id: string) {
      if (id === webBackendStubResolvedId) {
        return 'export function webBackend() { throw new Error("web backend is not included in desktop builds"); }\n';
      }
      if (id === webUnsupportedStubResolvedId) {
        return [
          "export function webUnsupported() { return null; }",
          "export function WebUnsupported() { return null; }",
          "",
        ].join("\n");
      }
      if (id === encoderResolvedId) {
        if (micExcluded) {
          return [
            "export class MicEncoder {",
            "  constructor(_out) {}",
            "  setPort(_port) {}",
            "}",
            "",
          ].join("\n");
        }
        return `export { MicEncoder } from ${JSON.stringify(encoderFile)};`;
      }
      if (id !== resolvedId) return null;
      const rows = active.map((spec) =>
        `  { module: ${JSON.stringify(spec.module)}, chunk: ${JSON.stringify(spec.chunk)}, entry: ${JSON.stringify(spec.entry)}, load: () => import(${JSON.stringify(entrySuffix(spec.entry))}) },`
      );
      return [
        `export const BUILD_PROFILE = ${JSON.stringify(selection.profile ?? "full")};`,
        `export const EXCLUDED_MODULE_IDS = ${JSON.stringify(excludedModules)};`,
        `export const ACTIVE_MODULE_ROUTES = [`,
        ...rows,
        `];`,
        "",
      ].join("\n");
    },
    generateBundle(_options: unknown, bundle: Record<string, any>) {
      const fileNames = Object.keys(bundle).sort();
      const chunks = Object.values(bundle).filter((item: any) => item.type === "chunk") as any[];
      const activeByModule = new Map(active.map((route) => [route.module, route]));
      const boundaries = MODULE_ROUTE_CATALOG.map((spec) => {
        const activeSpec = activeByModule.get(spec.module);
        const entry = activeSpec?.entry ?? spec.entry;
        const suffix = entrySuffix(entry);
        const entryChunks = chunks.filter((chunk) => {
          const facade = typeof chunk.facadeModuleId === "string" ? chunk.facadeModuleId : "";
          const moduleIds: string[] = Array.isArray(chunk.moduleIds) ? chunk.moduleIds : [];
          return facade.endsWith(suffix) || moduleIds.some((id) => id.endsWith(suffix));
        });
        const files = new Set<string>();
        for (const chunk of entryChunks) {
          files.add(chunk.fileName);
          const css = chunk.viteMetadata?.importedCss;
          if (css) for (const name of css) files.add(name);
        }
        const present = entryChunks.length > 0;
        if (present !== Boolean(activeSpec)) {
          throw new Error(`module route boundary ${spec.module} presence mismatch (present=${present})`);
        }
        return { module: spec.module, chunk: spec.chunk, entry, present, files: [...files].sort() };
      });
      const xtermFiles = fileNames.filter((name) => /xterm/i.test(name));
      const xtermChunks = chunks.filter((chunk) => /xterm/i.test(chunk.code ?? "")).map((chunk) => chunk.fileName);
      for (const { feature, target } of excludedTargets) {
        const leakedModules = chunks.flatMap((chunk) => chunkMatchesCodePaths(chunk, target));
        const filePatterns = (target.exclusive as { file_patterns?: string[] }).file_patterns ?? [];
        const leakedChunkNames = fileNames.filter((name) =>
          filePatterns.some((pattern) => name.toLowerCase().includes(pattern.toLowerCase())),
        );
        if (feature === "test-no-terminal" && xtermChunks.length > 0) {
          throw new Error(
            `test-no-terminal build still contains xterm code: files=${JSON.stringify(xtermFiles)} chunks=${JSON.stringify(xtermChunks)}`
          );
        }
        if (leakedModules.length > 0 || leakedChunkNames.length > 0) {
          throw new Error(
            `${feature} build still contains excluded ${target.module} code: modules=${JSON.stringify(leakedModules)} files=${JSON.stringify(leakedChunkNames)}`
          );
        }
      }
      const chunkSources = Object.entries(bundle)
        .filter(([, item]: [string, any]) => item.type === "chunk")
        .map(([file, item]: [string, any]) => ({
          file,
          sources: [...new Set(
            (Array.isArray(item.moduleIds) ? item.moduleIds : [])
              .map((id: string) => repoRelative(String(id)))
              .filter((rel: string) => rel.startsWith("client/src/")),
          )].sort(),
        }))
        .sort((left, right) => left.file.localeCompare(right.file));
      const manifest = {
        schemaVersion: 1,
        profile: selection.profile ?? "full",
        profileRouteModules: profileRouteModuleIds(selection),
        excludedModules,
        excludedRouteModules: excludedRoutes,
        pilotFeatures: excludedTargets.map(({ feature, target }) => ({ feature, module: target.module })),
        boundaries,
        dependencyFiles: xtermFiles,
        dependencyChunks: xtermChunks,
        chunkSources,
        files: fileNames,
      };
      this.emitFile({
        type: "asset",
        fileName: "module-chunks.json",
        source: JSON.stringify(manifest, null, 2) + "\n",
      });
    },
  };
}

// Tauri 的构建钩子设置 TAURI_ENV_PLATFORM。桌面版用原生解码器，只有网页控制台需要 Wasm。
if (!desktop) await import("./scripts/build-riv-web.mjs");


// M0-20: worker environments build separately, so they get the same
// microphone-encoder virtual boundary. Excluded builds receive a no-op stub
// and never import the mic-only encoder module.
function micEncoderBoundary() {
  const encoderId = "virtual:rete-mic-encoder";
  const resolvedId = "\0" + encoderId;
  const micExcluded = excludedModuleIds(parseBuildSelection(process.env)).includes("media.mic");
  const encoderFile = sourceFile("./src/lib/mic-encoder.ts");
  return {
    name: "rete-mic-encoder-boundary",
    resolveId(id: string) {
      return id === encoderId ? resolvedId : null;
    },
    load(id: string) {
      if (id !== resolvedId) return null;
      if (micExcluded) {
        return [
          "export class MicEncoder {",
          "  constructor(_out) {}",
          "  setPort(_port) {}",
          "}",
          "",
        ].join("\n");
      }
      return `export { MicEncoder } from ${JSON.stringify(encoderFile)};`;
    },
  };
}

export default defineConfig({
  plugins: [
    react(),
    reteModuleRoutes(),
    appLockMs !== null && {
      name: "rete-app-lock-marker",
      transformIndexHtml: () => [{
        tag: "meta",
        attrs: { name: "rete-app-lock-ms", content: String(appLockMs) },
        injectTo: "head",
      }],
    },
    otpPolicy !== null && {
      name: "rete-otp-policy-marker",
      transformIndexHtml: () => [{
        tag: "meta",
        attrs: { name: "rete-otp-policy", content: otpPolicy },
        injectTo: "head",
      }],
    },
  ],
  define: {
    "import.meta.env.RETE_DESKTOP": desktop,
    "import.meta.env.RETE_REGION_CAPTURE_INCLUDED": regionCaptureIncluded,
    // Keep opt-in session tool gates compile-time constants so disabled tools emit no implementation chunks.
    "import.meta.env.VITE_RETE_SCREEN_OCR":
      process.env.VITE_RETE_SCREEN_OCR === undefined ? "undefined" : JSON.stringify(process.env.VITE_RETE_SCREEN_OCR),
    "import.meta.env.VITE_RETE_LOCAL_PRINT":
      process.env.VITE_RETE_LOCAL_PRINT === undefined ? "undefined" : JSON.stringify(process.env.VITE_RETE_LOCAL_PRINT),
    __RETE_APP_LOCK_MS__: JSON.stringify(appLockMs),
    __RETE_OTP_POLICY__: JSON.stringify(otpPolicy),
    __RETE_MANAGED_QUALITY__: JSON.stringify(managedQuality),
    ...(whiteLabelBranding ? { __RETE_BRANDING__: JSON.stringify(whiteLabelBranding) } : {}),
  },
  // 相对路径：网页版放在反向代理的子路径下（例如 https://example.com/rete/）也能用
  base: "./",
  clearScreen: false,
  server: {
    // Tauri 期望固定端口
    port: 1420,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**"] },
    // 在浏览器里打开开发服务器 = 网页版：WebSocket 转给本机运行的 rete-web（见 README"开发"一节）
    proxy: { "/ws": { target: "http://127.0.0.1:8080", ws: true } },
  },
  build: {
    // WebView2 基于最新 Chromium；网页版也只支持有 WebCodecs 的新浏览器
    target: "es2023",
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 800,
    ...(portalInputs ? { rolldownOptions: { input: portalInputs } } : {}),
  },
  worker: {
    format: "es",
    plugins: () => [micEncoderBoundary()],
    // libopus-wasm 只在 Node 环境才动态导入它，浏览器的 Worker 不需要打包占位模块。
    rolldownOptions: { external: ["node:module"] },
  },
});
