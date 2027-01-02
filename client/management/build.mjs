import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const [output, ...extra] = process.argv.slice(2);
if (!output || extra.length) {
  console.error("사용법: node management/build.mjs <출력 폴더>");
  process.exitCode = 1;
} else {
  const outDir = resolve(output);
  const entries = await readdir(outDir).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (entries.length) throw new Error("Management build output must be empty");
  const software = process.env.RETE_MANAGEMENT_SOFTWARE_PROFILE === "synthetic";
  const recovery = process.env.RETE_MANAGEMENT_RECOVERY === "1";
  const workspace = process.env.RETE_MANAGEMENT_ORGANIZATION_WORKSPACE === "1";
  await build({
    root: fileURLToPath(new URL(".", import.meta.url)),
    configFile: false,
    envDir: false,
    mode: "production",
    publicDir: false,
    base: "/",
    define: {
      __RETE_MANAGEMENT_PREVIEW__: "false",
      __RETE_MANAGEMENT_RECOVERY__: recovery ? "true" : "false",
      __RETE_MANAGEMENT_ORGANIZATION_WORKSPACE__: workspace ? "true" : "false",
    },
    plugins: [{
      name: "management-software-profile",
      enforce: "pre",
      resolveId(source, importer) {
        // TeamPanel imports RoleControls, whose provider is only mounted in the synthetic
        // OrganizationWorkspace test; exclude that unreachable test-only transport from production.
        if (source === "../roleWithdrawal/RoleControls.tsx") return "\0rete:role-controls-absent";
        if (!software && source === "./SoftwarePreview.tsx") return "\0rete:software-preview-absent";
        if (!workspace && source === "../src/components/management/workspace/LiveOrganizationWorkspace.tsx") {
          return "\0rete:organization-workspace-absent";
        }
        if (
          (process.env.VITE_RETE_REDESIGN !== "1" || !workspace)
          && source === "../console/ConsoleRoot.tsx"
          && importer?.endsWith("src/components/management/workspace/LiveOrganizationWorkspace.tsx")
        ) {
          return "\0rete:console-root-absent";
        }
      },
      load(id) {
        if (id === "\0rete:role-controls-absent") return "export const RoleControls = () => null;";
        if (id === "\0rete:software-preview-absent") return "export const SoftwarePreview = null;";
        if (id === "\0rete:organization-workspace-absent") {
          return "export const LiveOrganizationWorkspace = null;";
        }
        if (id === "\0rete:console-root-absent") return "export const ConsoleRoot = () => null;";
      },
    }, react()],
    build: { outDir, emptyOutDir: false },
  });
}
