import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const [output, ...extra] = process.argv.slice(2);
if (!output || extra.length) {
  console.error("사용법: node client/tests/management/preview/build.mjs <출력 폴더>");
  process.exitCode = 1;
} else {
  await build({
    root: fileURLToPath(new URL(".", import.meta.url)),
    configFile: false,
    envFile: false,
    publicDir: false,
    base: "./",
    plugins: [react()],
    build: { outDir: resolve(output), emptyOutDir: false },
  });
  console.log("정적 서버를 127.0.0.1에만 바인딩해 시험 화면을 여세요.");
}
