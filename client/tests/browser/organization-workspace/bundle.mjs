const entry = "tests/browser/organization-workspace/page.js";
let esbuild;
try {
  esbuild = await import("esbuild");
} catch (error) {
  if (error.code !== "ERR_MODULE_NOT_FOUND" || !error.message.includes("'esbuild'")) throw error;
}

let assets;
if (esbuild) {
  const { outputFiles } = await esbuild.build({
    entryPoints: { fixture: entry },
    bundle: true,
    jsx: "automatic",
    outdir: ".",
    write: false,
  });
  assets = outputFiles.map(file => [file.path.split("/").at(-1), file.text]);
} else {
  const { build } = await import("vite");
  const { default: react } = await import("@vitejs/plugin-react");
  const { output } = await build({
    configFile: false, envFile: false, publicDir: false, logLevel: "silent", plugins: [react()],
    build: {
      write: false, cssCodeSplit: false, modulePreload: false,
      rolldownOptions: {
        input: entry,
        output: { inlineDynamicImports: true, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
      },
    },
  });
  assets = output.map(item => [item.fileName, item.type === "chunk" ? item.code : item.source]);
}
process.stdout.write(JSON.stringify(Object.fromEntries(assets)));
