import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const client = fileURLToPath(new URL("../", import.meta.url));
const sourcesUnderTest = [
  "/src/components/RoomTextPeer.tsx",
  "/src/components/RoomConversation.tsx",
  "/src/lib/room-text-channel.ts",
  "/src/lib/room-text-peer.ts",
  "/src/lib/room-text-approval.ts",
  "/src/lib/room-conversation.ts",
];

test("Vite room text entry includes peer code and CSS only in opt-in builds", async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), "rete-room-text-build-"));
  try {
    for (const flag of [undefined, "0", "1"]) {
      const enabled = flag === "1";
      const result = await build({
        root: client, configFile: false, envFile: false, publicDir: false, cacheDir,
        logLevel: "error", css: { postcss: { plugins: [] } },
        oxc: { jsx: { runtime: "automatic" } },
        define: { "import.meta.env.VITE_RETE_ROOM_TEXT": flag === undefined ? "undefined" : JSON.stringify(flag) },
        build: {
          write: false,
          minify: false,
          lib: { entry: join(client, "src/modules/room-text-entry.ts"), formats: ["es"], fileName: "room-text-entry" },
        },
      });
      const files = (Array.isArray(result) ? result : [result]).flatMap(output => output.output);
      const chunks = files.filter(file => file.type === "chunk");
      const entry = chunks.find(chunk => chunk.isEntry);
      assert.ok(entry?.exports.includes("loadRoomTextEntry"));
      const sources = chunks.flatMap(chunk => chunk.moduleIds).map(id => id.replaceAll("\\", "/"));
      for (const source of sourcesUnderTest) {
        assert.equal(sources.some(id => id.endsWith(source)), enabled, source);
      }
      const css = files.filter(file => file.type === "asset" && file.fileName.endsWith(".css"));
      assert.equal(css.some(file => String(file.source).includes(".room-text-peer")), enabled);
      assert.equal(chunks.some(chunk => chunk.code.includes("Room conversation unavailable")), enabled);
      assert.equal(entry.dynamicImports.length > 0, enabled);
    }
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});
