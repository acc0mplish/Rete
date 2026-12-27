import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createServer, type InlineConfig } from "vite";

export async function createTestServer(config: InlineConfig) {
  const cacheDir = await mkdtemp(resolve(tmpdir(), "rete-vite-"));
  const cleanup = () => rm(cacheDir, { recursive: true, force: true, maxRetries: 3 });
  try {
    const server = await createServer({ ...config, cacheDir });
    return {
      ssrLoadModule: server.ssrLoadModule.bind(server),
      async close() {
        try {
          await server.close();
        } finally {
          await cleanup();
        }
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
