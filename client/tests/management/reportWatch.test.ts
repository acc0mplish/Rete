import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { Inventory, ReportControl } from "../../src/components/management/contracts.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  plugins: [react()],
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
after(() => vite.close());

const { ReportWatchPanel } = await vite.ssrLoadModule("/src/components/management/ReportWatchPanel.tsx") as
  typeof import("../../src/components/management/ReportWatchPanel.tsx");

const control: ReportControl = {
  id: "device-001",
  generation: 3,
  revision: "a".repeat(64),
  suspended: false,
  events: [],
};

test("the report watch starts collapsed and performs no request before manual expansion", () => {
  let requests = 0;
  const inventory: Pick<Inventory, "reportWatch"> = {
    async reportWatch(id) {
      requests++;
      return { ok: true, data: { id, generation: control.generation, revision: control.revision, watch: null } };
    },
  };
  const html = renderToStaticMarkup(createElement(ReportWatchPanel, {
    control, inventory, scopeRevision: "scope-1", onAccessError() {}, onReload() {},
  }));

  assert.equal(requests, 0);
  assert.match(html, /data-testid="watch-toggle" aria-expanded="false" aria-controls="([^"]+)"/);
  const content = html.match(/aria-controls="([^"]+)"/)?.[1];
  assert.ok(content);
  assert.ok(html.includes(`id="${content}" class="rm-report-watch-content" hidden=""`));
  assert.match(html, /15분 동안 서버에 수락되는 다음 정기 보고/);
  assert.match(html, /기기에 보고를 요청하거나 보고 주기를 변경하지 않습니다/);
  assert.doesNotMatch(html, /data-testid="watch-(?:state|start|cancel|refresh)"/);
});
