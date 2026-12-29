import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import { inventory } from "../../management/inventory.ts";
import { rolloutPlan } from "../../src/components/management/rolloutPlan.ts";
import type * as Preview from "../../src/components/management/RolloutPreview.tsx";
import type { BulkPreflightPage, BulkPreflightResult } from "../../src/components/management/contracts.ts";
import type * as Recheck from "../../src/components/management/RolloutRecheck.tsx";

let vite: ViteDevServer | undefined;
let readRolloutRecheck: typeof Recheck.readRolloutRecheck;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    plugins: [react()],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ readRolloutRecheck } = await vite.ssrLoadModule("/src/components/management/RolloutRecheck.tsx") as typeof Recheck);
});

after(async () => {
  await vite?.close();
});

const receivedAt = "2026-12-27T00:27:00.123Z";
const original: BulkPreflightPage = {
  scopeRevision: "scope-1",
  asOf: "2026-12-27T00:30:00.123Z",
  items: [{
    id: "pilot", generation: 1, os: "macos", status: "enough",
    preflight: { arch: "arm64", requiredMiB: 256, space: "enough", receivedAt, screen: "granted", input: "granted" },
    versionEvidence: { source: "desktop", version: "1.0.0", target: "2.0.0", state: "below", receivedAt },
  }, {
    id: "excluded", generation: 1, os: "unknown", status: "never", preflight: null,
    versionEvidence: { source: "unreported", version: null, target: null, state: "unknown", receivedAt: null },
  }],
};
const targets = original.items.map(({ id }, index) => ({ id, editVersion: String(index).repeat(64) }));

function access(previewPreflight: NonNullable<Recheck.RolloutRecheckAccess["inventory"]["previewPreflight"]>) {
  return {
    inventory: { previewPreflight }, targets,
    onAccessError: () => assert.fail("unexpected access error"),
    onStale: () => assert.fail("read must leave stale handling to its caller"),
  } satisfies Recheck.RolloutRecheckAccess;
}

test("renders the wired recheck after stage groups and before original device rows", async () => {
  assert.ok(vite);
  const { RolloutPreviewResults } = await vite.ssrLoadModule("/src/components/management/RolloutPreview.tsx") as typeof Preview;
  const html = renderToStaticMarkup(createElement(RolloutPreviewResults, {
    plan: rolloutPlan(original),
    recheck: { original, access: access(async () => assert.fail("unexpected SSR request")) },
  }));
  const group = html.lastIndexOf('data-testid="rollout-group"');
  const button = html.indexOf('data-testid="rollout-recheck"');
  const row = html.indexOf('data-testid="rollout-row"');
  assert.ok(group >= 0 && group < button && button < row);
});

test("sends the whole original selection with edit versions, including excluded targets", async () => {
  const { signal } = new AbortController();
  let calls = 0;
  const outcome = await readRolloutRecheck(original, access(async (body, request) => {
    calls++;
    assert.deepEqual(body, { targets });
    assert.deepEqual(request, { scopeRevision: original.scopeRevision, signal, includeVersionEvidence: true, staleOnIdentityMismatch: true });
    return { ok: true, data: original };
  }), signal);

  assert.equal(calls, 1);
  assert.equal(outcome.kind, "ready");
  assert.equal(outcome.result.excluded, 1);
  assert.deepEqual(outcome.result.rows.map(row => [row.id, row.stage, row.outcome]), [["pilot", 0, "waiting"]]);
});

test("rechecks original exclusions in order and preserves the original candidate stages and denominator", async () => {
  const { signal } = new AbortController();
  const [pilot, excluded] = original.items;
  const pilots = Array.from({ length: 6 }, (_, index) => ({ ...pilot, id: `pilot-${index + 1}` }));
  const baseline: BulkPreflightPage = {
    ...original,
    items: [
      { ...excluded, id: "improved" },
      ...pilots,
      { ...excluded, id: "replaced" },
      { ...excluded, id: "changed" },
      { ...excluded, id: "unchanged" },
    ],
  };
  const recheckTargets = baseline.items.map(({ id }, index) => ({
    id, editVersion: index.toString(16).padStart(64, "0"),
  }));
  const reportAt = "2026-12-27T00:31:00.123Z";
  const current: BulkPreflightPage = {
    ...baseline,
    asOf: "2026-12-27T00:32:00.123Z",
    items: baseline.items.map(item => {
      const report = {
        ...pilot,
        id: item.id,
        preflight: { ...pilot.preflight!, receivedAt: reportAt },
        versionEvidence: { ...pilot.versionEvidence!, receivedAt: reportAt },
      };
      if (item.id === "unchanged") return item;
      if (item.id === "replaced") return { ...report, generation: 2, status: "outage", preflight: null };
      if (item.id === "changed") {
        return { ...report, status: "insufficient", preflight: { ...report.preflight, space: "insufficient" } };
      }
      return report;
    }),
  };

  const outcome = await readRolloutRecheck(baseline, {
    ...access(async body => {
      assert.deepEqual(body, { targets: recheckTargets });
      return { ok: true, data: current };
    }),
    targets: recheckTargets,
  }, signal);

  assert.equal(outcome.kind, "ready");
  assert.deepEqual(outcome.result.rows.map(({ id, stage }) => [id, stage]), [
    ["pilot-1", 0], ["pilot-2", 0], ["pilot-3", 0], ["pilot-4", 0], ["pilot-5", 0], ["pilot-6", 1],
  ]);
  assert.equal(outcome.result.excluded, 4);
  assert.equal(outcome.result.rows.length + outcome.result.excluded, baseline.items.length);
  assert.deepEqual("exclusions" in outcome ? outcome.exclusions : undefined, [
    { id: "improved", generation: 1, before: "never", after: null, kind: "candidate" },
    { id: "replaced", generation: 1, before: "never", after: null, kind: "generation" },
    { id: "changed", generation: 1, before: "never", after: "insufficient", kind: "different" },
    { id: "unchanged", generation: 1, before: "never", after: "never", kind: "same" },
  ]);
});

test("live recheck discards only confirmed identity mismatches on HTTP 200", async t => {
  const { signal } = new AbortController();
  const request = { scopeRevision: original.scopeRevision, signal, includeVersionEvidence: true };
  const reversed = { ...original, items: [...original.items].reverse() };
  const cases = [
    [200, { ...original, scopeRevision: "scope-2" }, "stale"],
    [200, { ...original, items: original.items.slice(1) }, "stale"],
    [200, reversed, "stale"],
    [200, { ...original, items: [{ ...original.items[0], id: "other" }, original.items[1]] }, "stale"],
    [200, { ...original, asOf: "invalid" }, "error"],
    [200, original, "ready"],
    [503, reversed, "error"],
  ] as const;
  let response: Response;
  const fetchMock = t.mock.method(globalThis, "fetch", () => response.clone());
  const preview = inventory.previewPreflight!;
  for (const [status, page, kind] of cases) {
    response = Response.json(page, { status });
    const outcome = await readRolloutRecheck(original, access(preview), signal);
    assert.equal(outcome.kind, kind);
    const [url, init] = fetchMock.mock.calls.at(-1)!.arguments;
    assert.ok(String(url).endsWith("/preflight-preview"));
    assert.deepEqual(JSON.parse(String(init?.body)), { targets });
    assert.deepEqual(Object.keys(init?.headers ?? {}).sort(),
      ["Accept", "Content-Type", "X-Rete-Scope-Revision", "X-Rete-Version-Evidence"]);
    if (kind === "stale") {
      assert.deepEqual(await preview({ targets }, { ...request, staleOnIdentityMismatch: true }),
        { ok: false, error: { status: 409, code: "stale-preflight-preview" } });
      assert.deepEqual(await preview({ targets }, request), { ok: false, error: { status: 503, code: "unavailable" } });
    }
  }
});

test("routes stale selection separately from retryable failures", async () => {
  const { signal } = new AbortController();
  const cases = [
    [{ ok: false, error: { status: 409, code: "stale-preflight-preview" } }, "stale"],
    [{ ok: false, error: { status: 404, code: "not-found" } }, "stale"],
    [{ ok: true, data: { ...original, items: [...original.items].reverse() } }, "stale"],
    [{ ok: true, data: { ...original, scopeRevision: "scope-2" } }, "stale"],
    [{ ok: true, data: { ...original, asOf: "2026-12-27T00:29:00.123Z" } }, "error"],
    [{ ok: false, error: { status: 503, code: "unavailable" } }, "error"],
  ] satisfies [BulkPreflightResult, string][];
  for (const [response, kind] of cases) {
    assert.equal((await readRolloutRecheck(original, access(async () => response), signal)).kind, kind);
  }
  assert.equal((await readRolloutRecheck(original, access(async () => {
    throw new Error("network failure");
  }), signal)).kind, "error");
});

test("discards late outcomes while forwarding late access errors", async () => {
  const cases = [
    { ok: true, data: original },
    { ok: false, error: { status: 404, code: "not-found" } },
    { ok: false, error: { status: 401, code: "unauthenticated" } },
    { ok: false, error: { status: 403, code: "forbidden" } },
    { ok: false, error: { status: 503, code: "unavailable" } },
  ] satisfies BulkPreflightResult[];
  const reported: number[] = [];
  for (const response of cases) {
    const controller = new AbortController();
    const deferred = Promise.withResolvers<BulkPreflightResult>();
    const pending = readRolloutRecheck(original, {
      ...access(() => deferred.promise), onAccessError: error => reported.push(error.status),
    }, controller.signal);
    controller.abort();
    deferred.resolve(response);
    assert.equal((await pending).kind, "discarded");
  }
  assert.deepEqual(reported, [401, 403]);
});
