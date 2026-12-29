import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { BulkPreflightPage } from "../../src/components/management/contracts.ts";
import type * as Readiness from "../../src/components/management/InstallReadiness.tsx";
import type * as Preview from "../../src/components/management/RolloutPreview.tsx";
import type * as Recheck from "../../src/components/management/RolloutRecheck.tsx";
import { rolloutPlan } from "../../src/components/management/rolloutPlan.ts";

let vite: ViteDevServer | undefined;
let readiness: typeof Readiness;
let preview: typeof Preview;
let recheck: typeof Recheck;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    plugins: [react()],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  readiness = await vite.ssrLoadModule("/src/components/management/InstallReadiness.tsx") as typeof Readiness;
  preview = await vite.ssrLoadModule("/src/components/management/RolloutPreview.tsx") as typeof Preview;
  recheck = await vite.ssrLoadModule("/src/components/management/RolloutRecheck.tsx") as typeof Recheck;
});

after(async () => {
  await vite?.close();
});

const original: BulkPreflightPage = {
  asOf: "2026-12-27T00:30:00.000Z", scopeRevision: "scope-1",
  items: ["recovering", "blocked", "reenrolled"].map(id => ({
    id, generation: 1, os: "unknown", status: "never", preflight: null,
    versionEvidence: { source: "unreported", version: null, target: null, state: "unknown", receivedAt: null },
  })),
};
const targets = original.items.map(({ id }) => ({ id, editVersion: "a".repeat(64) }));
const receivedAt = "2026-12-27T00:31:00.000Z";
const current: BulkPreflightPage = {
  ...original, asOf: receivedAt,
  items: original.items.map(({ id, generation }) => ({
    id, generation: id === "reenrolled" ? generation + 1 : generation, os: "macos", status: "enough",
    preflight: {
      arch: "arm64", requiredMiB: 256, space: "enough", receivedAt, screen: "granted",
      input: id === "blocked" ? "denied" : "granted",
    },
    versionEvidence: { source: "desktop", version: "1.0.0", target: "2.0.0", state: "below", receivedAt },
  })),
};

function access(previewPreflight: NonNullable<Recheck.RolloutRecheckAccess["inventory"]["previewPreflight"]>) {
  return {
    inventory: { previewPreflight }, targets,
    onAccessError: () => assert.fail("unexpected access error"),
    onStale: () => assert.fail("read must leave stale handling to its caller"),
  } satisfies Recheck.RolloutRecheckAccess;
}

test("all excluded still offers an enabled read-only recheck with no pilot group", () => {
  const html = renderToStaticMarkup(createElement(preview.RolloutPreviewResults, {
    plan: rolloutPlan(original),
    recheck: { original, access: access(async () => assert.fail("render must not request a preview")) },
  }));
  assert.match(html, /<button type="button" data-testid="rollout-recheck">/);
  assert.doesNotMatch(html, /data-testid="rollout-group"|<form\b/);
});

test("read-only refresh shows per-device current status and actions without promoting recovered devices", async () => {
  const { signal } = new AbortController();
  let calls = 0;
  const outcome = await recheck.readRolloutRecheck(original, access(async (body, options) => {
    calls++;
    assert.deepEqual(body, { targets });
    assert.deepEqual(options, {
      scopeRevision: original.scopeRevision, signal, includeVersionEvidence: true, staleOnIdentityMismatch: true,
    });
    return { ok: true, data: current };
  }), signal);
  assert.equal(calls, 1);
  assert.equal(outcome.kind, "ready");
  assert.deepEqual(outcome.result.rows, []);
  assert.equal(outcome.result.excluded, original.items.length);
  const html = renderToStaticMarkup(createElement(readiness.InstallReadiness, {
    rows: outcome.readiness, asOf: outcome.result.asOf, refreshed: true,
  }));
  assert.match(html, /기기별 재점검 결과/);
  assert.match(html, /data-device-id="recovering"[^]*?후보 조건 충족[^]*?<\/li>/);
  assert.match(html, /data-device-id="blocked"[^]*?플랫폼 점검 항목 미충족[^]*?화면 기록과 입력 제어 권한/);
  assert.match(html, /data-device-id="reenrolled"[^]*?같은 등록 세대의 보고 확인 불가/);
  assert.match(html, /선택 기능의 드라이버 상태는 이 보고에서 확인할 수 없습니다/);
  assert.doesNotMatch(html, /첫 보고 대기|<button\b|<form\b/);
});

test("missing or unauthorized response targets yield no refreshed rows", async () => {
  const { signal } = new AbortController();
  for (const page of [
    { ...current, items: current.items.slice(1) },
    { ...current, items: [{ ...current.items[0], id: "outside-scope" }, ...current.items.slice(1)] },
    { ...current, scopeRevision: "scope-2" },
  ]) {
    assert.deepEqual(await recheck.readRolloutRecheck(original, access(async () => ({
      ok: true, data: page,
    })), signal), { kind: "stale" });
  }
});

test("mismatched request targets are rejected before issuing a preview", async () => {
  const { signal } = new AbortController();
  const result = await recheck.readRolloutRecheck(original, {
    ...access(async () => assert.fail("unexpected preview request")),
    targets: targets.slice(1),
  }, signal);
  assert.deepEqual(result, { kind: "stale" });
});

test("a newer page with older receipts cannot mark an exclusion recovered or a pilot waiting", async () => {
  const baseline = { ...current, items: current.items.slice(0, 2) };
  const page = {
    ...baseline, asOf: "2026-12-27T00:32:00.000Z",
    items: baseline.items.map(({ id }) => ({
      ...current.items[0], id,
      preflight: { ...current.items[0].preflight!, receivedAt: original.asOf },
      versionEvidence: { ...current.items[0].versionEvidence!, receivedAt: original.asOf },
    })),
  };
  const outcome = await recheck.readRolloutRecheck(baseline, {
    ...access(async () => ({ ok: true, data: page })), targets: targets.slice(0, 2),
  }, new AbortController().signal);
  assert.equal(outcome.kind, "ready");
  assert.deepEqual(outcome.readiness.map(row => row.kind), ["unverified", "unverified"]);
  assert.deepEqual(outcome.exclusions, []);
  assert.deepEqual(outcome.result.rows.map(row => row.outcome), ["unverified"]);
  const html = renderToStaticMarkup(createElement(readiness.InstallReadiness, {
    rows: outcome.readiness, asOf: outcome.result.asOf, refreshed: true,
  }));
  assert.doesNotMatch(html, /후보 조건 충족/);
});

test("repeated checks reject regressed and conflicting receipts across readiness, exclusions and pilot", async () => {
  const time = (minute: number) => `2026-12-27T12:0${minute}:00.000Z`;
  function reports(minute: number, denied: boolean): BulkPreflightPage {
    const receivedAt = time(minute);
    return {
      ...current, asOf: time(3),
      items: current.items.slice(0, 2).map(item => ({
        ...item,
        preflight: { ...item.preflight!, receivedAt, input: denied && item.id === "blocked" ? "denied" : "granted" },
        versionEvidence: { ...item.versionEvidence!, receivedAt },
      })),
    };
  }
  const baseline = { ...reports(0, true), asOf: time(0) };
  const snapshot = structuredClone(baseline);
  const history = new Map();
  async function read(page: BulkPreflightPage) {
    const outcome = await recheck.readRolloutRecheck(baseline, {
      ...access(async () => ({ ok: true, data: page })), targets: targets.slice(0, 2),
    }, new AbortController().signal, history);
    assert.equal(outcome.kind, "ready");
    assert.deepEqual(outcome.result.rows.map(row => row.id), ["recovering"]);
    assert.equal(outcome.result.excluded, 1);
    return outcome;
  }
  assert.equal((await read(reports(2, true))).exclusions[0].kind, "same");
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const outcome = await recheck.readRolloutRecheck(baseline, {
      ...access(async () => {
        if (cancel) controller.abort();
        return { ok: true, data: { ...reports(3, true), scopeRevision: cancel ? baseline.scopeRevision : "other" } };
      }), targets: targets.slice(0, 2),
    }, controller.signal, history);
    assert.equal(outcome.kind, cancel ? "discarded" : "stale");
  }
  for (const minute of [1, 2]) {
    const page = reports(minute, false);
    const [pilot, excluded] = page.items;
    const outcome = await read({ ...page, items: [
      { ...pilot, versionEvidence: { ...pilot.versionEvidence!, version: "2.0.0", state: "met" } }, excluded,
    ] });
    assert.deepEqual(outcome.readiness.map(row => row.kind), ["unverified", "unverified"]);
    assert.deepEqual(outcome.exclusions, []);
    assert.deepEqual(outcome.result.rows.map(row => [row.outcome, row.after, row.receivedAt]),
      [["unverified", null, null]]);
  }
  const recovered = await read(reports(3, false));
  assert.equal(recovered.exclusions[0].kind, "candidate");
  assert.equal(recovered.result.rows[0].outcome, "below");
  assert.deepEqual(baseline, snapshot);
});
