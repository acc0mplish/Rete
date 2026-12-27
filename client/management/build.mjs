import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const [output, ...extra] = process.argv.slice(2);
if (!output || extra.length) {
  console.error("사용법: node management/build.mjs <출력 폴더>");
  process.exitCode = 1;
} else {
  await build({
    root: fileURLToPath(new URL(".", import.meta.url)),
    configFile: false,
    envDir: false,
    mode: "production",
    publicDir: false,
    base: "/",
    define: { __RETE_MANAGEMENT_PREVIEW__: "false" },
    plugins: [react()],
    build: { outDir: resolve(output), emptyOutDir: false },
  });
}
