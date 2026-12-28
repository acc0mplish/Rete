import { existsSync } from "node:fs";
import path from "node:path";
import { isMacBuildTarget } from "./white-label.mjs";

export function macNoticeConfigs(clientDir, {
  args = [],
  env = process.env,
  platform = process.platform,
} = {}) {
  if (args[0] !== "build") return [];

  // The plist detector also accepts Apple mobile triples. Check the
  // effective explicit target before using its platform fallback.
  let target = String(env.TAURI_ENV_TARGET_TRIPLE ?? "").trim();
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") break;
    if (arg === "--target" || arg === "-t") {
      target = args[++index] ?? "";
    } else if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length);
    } else if (arg.startsWith("-t")) {
      target = arg.slice(2).replace(/^=/, "");
    }
  }
  if (target && !/^(?:[a-z0-9_]+-apple-darwin|darwin|macos)$/i.test(target)) return [];
  if (!isMacBuildTarget({ env: { ...env, TAURI_ENV_TARGET_TRIPLE: target }, platform })) return [];

  if (env.RETE_PACKAGE_NOTICES !== "1" &&
      !existsSync(path.join(clientDir, "public", "rete-package-notices.html"))) {
    return [];
  }
  return [path.resolve(clientDir, "src-tauri", "tauri.notices.conf.json")];
}
