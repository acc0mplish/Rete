import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type {
  BatchDeviceDetail, BatchWatchItem, BatchWatchPage, InventoryError, InventoryResult,
} from "../../src/components/management/contracts.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  plugins: [react()],
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
after(() => vite.close());

const { BatchDevice, settleBatchDevice } = await vite.ssrLoadModule("/src/components/management/BatchDevice.tsx") as
  typeof import("../../src/components/management/BatchDevice.tsx");
const { BatchWatchResults, batchWatchReducer } = await vite.ssrLoadModule("/src/components/management/BatchWatch.tsx") as
  typeof import("../../src/components/management/BatchWatch.tsx");

const startedAt = "2026-12-27T00:00:00.000Z";
const finishedAt = "2026-12-27T00:00:01.000Z";
const lastReportAt = "2026-12-27T00:00:02.000Z";
const waiting: BatchWatchItem = Object.freeze({
  id: "device-1", generation: 1, watchId: "d837fafd-7638-4893-a141-28a57b518276",
  state: "waiting", finishedAt: null, sequence: null,
});
const received: BatchWatchItem = Object.freeze({ ...waiting, state: "received", finishedAt, sequence: 41 });
const page: BatchWatchPage = Object.freeze({
  scopeRevision: "scope-1", operationId: "d837fafd-7638-4893-a141-28a57b518275",
  startedAt, snapshotHash: "a".repeat(64), items: Object.freeze([waiting]),
});
const detail: BatchDeviceDetail = {
  scopeRevision: page.scopeRevision, operationId: page.operationId, startedAt, snapshotHash: page.snapshotHash,
  item: received, asOf: lastReportAt, status: "normal", lastReportAt, lastSequence: 42,
};
const labels = {
  waiting: "대기 중", received: "수신 확인", busy: "기존 확인 진행 중", suspended: "보고 정지",
  interrupted: "중단됨", cancelled: "취소됨", expired: "만료됨",
};

function renderDetail(current: BatchDeviceDetail) {
  return renderToStaticMarkup(createElement(BatchDevice, {
    state: { kind: "ready", id: waiting.id, detail: current }, panelId: "device-detail",
    labels, time: value => createElement("time", { dateTime: value }, value),
    onRefresh() {}, onClose() {},
  }));
}

test("SSR keeps saved rows read-only and renders current evidence in a separate inline detail", () => {
  const saved = renderToStaticMarkup(createElement(BatchWatchResults, { page }));
  assert.match(saved, /<dt>상태<\/dt><dd>대기 중<\/dd>/);
  assert.doesNotMatch(saved, /data-testid="batch-device-/);

  const html = renderDetail(detail);
  assert.match(html, /data-testid="batch-device-detail"/);
  assert.match(html, /data-testid="batch-device-refresh"/);
  assert.match(html, /data-testid="batch-device-close"/);
  assert.match(html, /<dt>최신 작업 상태<\/dt><dd>수신 확인<\/dd>/);
  assert.match(html, /<dt>조회 시각<\/dt><dd><time/);
  assert.match(html, /<dt>보고 상태<\/dt><dd>보고 정상<\/dd>/);
  assert.match(html, /<dt>마지막 수신 순번<\/dt><dd>42<\/dd>/);
  assert.ok(html.includes(`<dt>마지막 수신 시각</dt><dd><time dateTime="${lastReportAt}">`));
  assert.match(html, /추가 보고 있음/);
  assert.match(renderDetail({ ...detail, lastSequence: 41, lastReportAt: finishedAt }), /추가 보고 없음/);
  for (const status of ["suspended", "outage"] as const) {
    const historical = renderDetail({ ...detail, item: waiting, status });
    assert.match(historical, /<dt>최신 작업 상태<\/dt><dd>대기 중<\/dd>/);
    assert.match(historical, /<dt>과거 수신 순번<\/dt><dd>42<\/dd>/);
    assert.match(historical, /비교 불가/);
    assert.doesNotMatch(historical, /추가 보고 있음/);
  }
});

test("a refresh preserves the previous successful terminal state, time and sequence", () => {
  const { signal } = new AbortController();
  const result = (item: BatchWatchItem): InventoryResult<BatchDeviceDetail> => ({
    ok: true, data: { ...detail, item },
  });
  const access = () => assert.fail("unexpected access error");
  assert.equal(settleBatchDevice(result(received), signal, waiting, access).kind, "ready");
  assert.equal(settleBatchDevice(result(received), signal, received, access).kind, "ready");
  for (const item of [waiting, { ...received, finishedAt: lastReportAt }, { ...received, sequence: 42 }]) {
    assert.equal(settleBatchDevice(result(item), signal, received, access).kind, "error");
  }
  assert.equal(page.items[0].state, "waiting");
});

test("only an active detail 404 clears the parent result and reports an error", async () => {
  const missing = { ok: false, error: { status: 404, code: "not-found" } } as const;
  const saved = batchWatchReducer(undefined, { type: "success", page });
  const controller = new AbortController();
  const access = () => assert.fail("unexpected access error");
  const pending = Promise.resolve(missing).then(result => settleBatchDevice(result, controller.signal, waiting, access));
  controller.abort();
  assert.equal((await pending).kind, "ignored");
  assert.equal(saved.page, page);
  assert.equal(saved.error, null);

  const outcome = settleBatchDevice(missing, new AbortController().signal, waiting, access);
  assert.equal(outcome.kind, "missing");
  const cleared = batchWatchReducer(saved, { type: "detail-missing" });
  assert.equal(cleared.page, null);
  assert.equal(cleared.error, 404);
});

test("late access errors still reach the session handler", () => {
  const controller = new AbortController();
  controller.abort();
  const errors: InventoryError[] = [
    { status: 401, code: "unauthenticated" },
    { status: 403, code: "forbidden" },
  ];
  const seen: InventoryError[] = [];
  for (const error of errors) {
    const outcome = settleBatchDevice({ ok: false, error }, controller.signal, waiting, value => seen.push(value));
    assert.equal(outcome.kind, "ignored");
  }
  assert.deepEqual(seen, errors);
});
