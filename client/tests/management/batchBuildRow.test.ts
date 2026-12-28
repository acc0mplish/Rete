import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { BatchBuildRow as BatchBuildRowComponent } from "../../src/components/management/BatchBuilds.tsx";

let vite: ViteDevServer | undefined;
let BatchBuildRow: typeof BatchBuildRowComponent;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ BatchBuildRow } = await vite.ssrLoadModule("/src/components/management/BatchBuilds.tsx"));
});

after(async () => { await vite?.close(); });

const row = {
  id: "pc1",
  status: "normal",
  lastSequence: 3,
  lastReportAt: "2026-01-01T00:01:00.000Z",
} as const;

const item = {
  id: "pc1",
  generation: 1,
  state: "received",
  watchId: "d09e129d-c47b-46fb-98e2-a64c2252c9f4",
  sequence: 2,
  finishedAt: "2026-01-01T00:00:00.000Z",
} as const;

const build = {
  schemaVersion: 1,
  os: "linux",
  profile: "agent",
  version: "1.2.3",
  terminalExcluded: true,
  microphoneExcluded: false,
  receivedAt: row.lastReportAt,
} as const;

function render(metadata: typeof build | null) {
  return renderToStaticMarkup(createElement(BatchBuildRow, { item, row, build: metadata }));
}

function visibleText(html: string) {
  return html.replace(/<[^>]+>/g, " ");
}

test("BatchBuildRow renders a received build with Korean labels and no raw schemaVersion", () => {
  const html = render(build);
  assert.match(html, /data-testid="batch-build-row"/);
  assert.match(html, /1\.2\.3/);
  assert.match(visibleText(html), /[가-힣]{2,}/);
  assert.doesNotMatch(html, /schemaVersion/i);
});

test("BatchBuildRow omits the version when no build metadata is available", () => {
  const html = render(null);
  assert.match(html, /data-testid="batch-build-row"/);
  assert.doesNotMatch(html, /1\.2\.3/);
  assert.match(visibleText(html), /[가-힣]{2,}/);
  assert.doesNotMatch(html, /schemaVersion/i);
});
