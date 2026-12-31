import { build } from "vite"
import react from "@vitejs/plugin-react"
import { resolve } from "node:path"
import { readFileSync, writeFileSync } from "node:fs"

const entryId = resolve("src/inspect.jsx")
const root = process.env.WORK

const output = await build({
  configFile: false,
  publicDir: false,
  plugins: [
    react(),
    {
      name: "test",
      enforce: "pre",
      resolveId(id) {
        if (id === entryId) return id
      },
      load(id) {
        if (id === entryId) return readFileSync(root + "/page.jsx", "utf8")
      },
    },
  ],
  build: {
    write: false,
    cssCodeSplit: false,
    rolldownOptions: {
      input: entryId,
      output: { inlineDynamicImports: true },
    },
  },
})

for (const file of output.output) {
  if (file.type === "chunk" || file.fileName.endsWith(".css")) {
    const extension = file.type === "chunk" ? "js" : "css"
    const contents = file.type === "chunk" ? file.code : file.source
    writeFileSync(root + "/app." + extension, contents)
  }
}
