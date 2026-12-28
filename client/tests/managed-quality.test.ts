import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import type { InlineConfig } from "vite";
import type { ManagedQuality } from "../src/lib/managed-quality.ts";
import { createTestServer } from "./vite-test-cache.ts";

const source = "/src/lib/managed-quality.ts";
const policy: ManagedQuality = {
  server: "relay.example.com:443",
  quality: { fps: 60, bitrateKbps: 4000, maxShort: 1080, adaptive: false, codec: "h264" },
};

const viteConfig: InlineConfig = {
  root: fileURLToPath(new URL("../", import.meta.url)),
  configFile: false,
  envFile: false,
  appType: "custom",
  server: { middlewareMode: true, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
};

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let unconfigured: typeof import("../src/lib/managed-quality.ts");

before(async () => {
  vite = await createTestServer(viteConfig);
  unconfigured = await vite.ssrLoadModule(source) as typeof unconfigured;
});

after(async () => {
  await vite?.close();
});

test("parses valid managed quality and treats only undefined as absent", () => {
  const { parseManagedQuality, managedQuality } = unconfigured;
  assert.equal(parseManagedQuality(undefined), null);
  assert.equal(managedQuality(policy.server), null);
  for (const [server, codec] of [
    [policy.server, "h264"],
    ["192.0.2.1:65535", "h265"],
    ["relay.example.com:1", "av1"],
    [policy.server, "riv"],
  ]) {
    const candidate = { server, quality: { ...policy.quality, codec } };
    assert.deepEqual(parseManagedQuality(JSON.stringify(candidate)), candidate);
  }
});

test("rejects malformed managed quality without leaking input", () => {
  const { parseManagedQuality } = unconfigured;
  const secret = "private-fixture";
  const invalid = [
    "", " ", "null", "[]", `"${secret}" trailing`,
    JSON.stringify({ ...policy, extra: secret }),
    ...[
      `${secret}@relay.example.com:443`, "https://relay.example.com:443",
      "relay.example.com:443/path", "relay.example.com:443\n", "réte.example.com:443",
      "relay..example.com:443", `${"a".repeat(64)}.example.com:443`,
      "relay.example.com", "relay.example.com:0443", "relay.example.com:0",
      "relay.example.com:65536", "192.0.2.256:443",
    ].map((server) => JSON.stringify({ ...policy, server })),
    JSON.stringify({ server: policy.server, quality: null }),
    JSON.stringify({ server: policy.server, quality: {} }),
    ...[
      { extra: secret }, { fps: 25 }, { bitrateKbps: 499 }, { bitrateKbps: 500.5 },
      { maxShort: 1000 }, { adaptive: "false" }, { codec: "av1High" },
    ].map((change) => JSON.stringify({ ...policy, quality: { ...policy.quality, ...change } })),
  ];
  for (const [index, raw] of invalid.entries()) {
    assert.throws(() => parseManagedQuality(raw), (error: unknown) => {
      assert.ok(error instanceof Error);
      const diagnostic = inspect(error, { depth: null, showHidden: true });
      assert.ok(!diagnostic.includes(secret));
      if (raw.length > 5) assert.ok(!diagnostic.includes(raw));
      return true;
    }, `invalid input case ${index + 1}`);
  }
});

test("Vite-defined quality matches only the exact relay and returns fresh copies", async () => {
  const configured = await createTestServer({
    ...viteConfig,
    define: { __RETE_MANAGED_QUALITY__: JSON.stringify(policy) },
  });
  try {
    const { managedQuality } = await configured.ssrLoadModule(source) as typeof unconfigured;
    assert.equal(managedQuality("other.example.com:443"), null);
    assert.equal(managedQuality("relay.example.com:444"), null);
    assert.equal(managedQuality("RELAY.example.com:443"), null);

    const quality = managedQuality(policy.server);
    assert.deepEqual(quality, policy.quality);
    assert.ok(quality);
    quality.fps = 30;
    const next = managedQuality(policy.server);
    assert.notStrictEqual(next, quality);
    assert.deepEqual(next, policy.quality);
  } finally {
    await configured.close();
  }
});
