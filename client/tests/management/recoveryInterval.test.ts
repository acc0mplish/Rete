import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { GroupRecoveriesPage } from "../../src/components/management/contracts.ts";
import type { GroupRecoveriesResults } from "../../src/components/management/GroupRecoveries.tsx";
import { recoveryInterval } from "../../src/components/management/recoveryInterval.ts";

const previousAt = "2026-12-27T23:57:00.000Z";
const firstAt = "2026-12-28T00:00:00.001Z";
const confirmedAt = "2026-12-28T00:00:01.001Z";
const page: GroupRecoveriesPage = {
  siteId: "site", groupId: "a".repeat(64), phase: null, device: null, scopeRevision: "revision",
  asOf: confirmedAt, from: "2026-12-27T00:00:01.001Z",
  counts: { observing: 0, confirmed: 0 }, items: [],
};

let vite: ViteDevServer | undefined;
let Results: typeof GroupRecoveriesResults;
before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ GroupRecoveriesResults: Results } = await vite.ssrLoadModule("/src/components/management/GroupRecoveries.tsx"));
});
after(async () => { await vite?.close(); });

function render(result: GroupRecoveriesPage) {
  return renderToStaticMarkup(createElement(Results, {
    page: result, onFollow: () => assert.fail("unexpected follow"),
  }));
}

test("recovery intervals preserve milliseconds and handle invalid or reversed times", () => {
  assert.equal(recoveryInterval(previousAt, firstAt), "180.001초");
  assert.equal(recoveryInterval(previousAt, "2026-12-28T00:00:00.000Z"), "180초");
  assert.equal(recoveryInterval(firstAt, confirmedAt), "1초");
  assert.equal(recoveryInterval(firstAt, firstAt), "0초");
  assert.equal(recoveryInterval(firstAt, previousAt), "미확인");
  assert.equal(recoveryInterval("invalid", firstAt), "미확인");
  assert.equal(recoveryInterval(firstAt, "invalid"), "미확인");
});

test("observing results show the reporting gap and confirmed results also show the second interval", () => {
  const device = { id: "device-a", generation: 1 };
  const observing = render({
    ...page, counts: { observing: 1, confirmed: 0 },
    items: [{
      ...device, lastReportAt: firstAt,
      recovery: { phase: "observing", previousAt, firstAt, confirmedAt: null },
    }],
  });
  const confirmed = render({
    ...page, counts: { observing: 0, confirmed: 1 },
    items: [{
      ...device, lastReportAt: confirmedAt,
      recovery: { phase: "confirmed", previousAt, firstAt, confirmedAt },
    }],
  });
  for (const html of [observing, confirmed]) {
    assert.match(html, /지연 전부터 첫 수신까지<\/dt><dd[^>]*data-testid="group-recovery-gap"[^>]*>180\.001초<\/dd>/);
  }
  assert.doesNotMatch(observing, /group-recovery-interval|첫 수신부터 두 번째까지/);
  assert.match(confirmed, /첫 수신부터 두 번째까지<\/dt><dd[^>]*data-testid="group-recovery-interval"[^>]*>1초<\/dd>/);
});

test("outage and empty results show their status without any intervals", () => {
  const outage = render({ ...page, collectionOutage: { lastConfirmedAt: null } });
  const empty = render(page);
  assert.match(outage, /data-testid="group-recovery-outage".*지연 후 수신 판단을 보류합니다/);
  assert.match(empty, /조건에 맞는 기기가 없습니다/);
  for (const html of [outage, empty]) {
    assert.doesNotMatch(html, /group-recovery-(gap|interval)/);
  }
});
