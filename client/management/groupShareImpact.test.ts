import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const scopeRevision = "synthetic-scope";
const targets = ["pc1", "pc2"].map(id => ({ id, editVersion: "a".repeat(64) }));
const body = { targets, group: "lab" };
const counts = { inventory: 0, policy: 0, watches: 0 };
const items = targets.map((target, index) => ({ ...target, before: counts, changed: index === 0 }));
const page = { scopeRevision, asOf: "2026-12-27T00:03:00.000Z", siteId: "lab", group: body.group, after: counts, items };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

function withShares(first: unknown, second: unknown) {
  return { ...page, items: [{ ...items[0], teamShares: first }, { ...items[1], teamShares: second }] };
}

test("group share impact requires explicit opt-in and validates each count and the total", async t => {
  const request = { scopeRevision, signal: new AbortController().signal };
  const preview = inventory.previewGroupImpact!;
  let payload: unknown = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(payload));
  for (const includeTeamShares of [undefined, false]) {
    assert.deepEqual(await preview(body, { ...request, includeTeamShares }), { ok: true, data: page });
    const init = fetch.mock.calls.at(-1)!.arguments[1];
    assert.equal(new Headers(init.headers).has("X-Rete-Team-Book-Impact"), false);
  }

  const optedIn = { ...request, includeTeamShares: true };
  payload = withShares(0, 100);
  assert.deepEqual(await preview(body, optedIn), { ok: true, data: payload });
  const init = fetch.mock.calls.at(-1)!.arguments[1];
  assert.equal(new Headers(init.headers).get("X-Rete-Team-Book-Impact"), "1");
  assert.equal(init.body, JSON.stringify(body));
  assert.deepEqual(await preview(body, request), unavailable);

  payload = withShares(40, 60);
  assert.deepEqual(await preview(body, optedIn), { ok: true, data: payload });
  for (payload of [
    page, withShares(0, undefined), withShares(undefined, 0), withShares(101, 0), withShares(50, 51),
    withShares(-1, 0), withShares(0, 0.5), withShares(0, Number.MAX_SAFE_INTEGER + 1),
    withShares("0", 0), withShares(null, 0), { ...withShares(0, 0), teamShares: 0 },
    { ...page, items: [{ ...items[0], teamShares: 0, extra: true }, { ...items[1], teamShares: 0 }] },
  ]) {
    assert.deepEqual(await preview(body, optedIn), unavailable);
  }
});

test("group share impact preserves scoped errors and cancellation after opt-in", async t => {
  let status = 200;
  let code = "";
  let abort = false;
  let controller = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    if (abort) controller.abort();
    return status === 401 || status === 403
      ? new Response("malformed", { status })
      : Response.json(status === 200 ? withShares(1, 0) : { code }, { status });
  });
  const preview = (revision = scopeRevision) => inventory.previewGroupImpact!(
    body, { scopeRevision: revision, signal: controller.signal, includeTeamShares: true },
  );
  assert.deepEqual(await preview(""), { ok: false, error: { status: 403, code: "forbidden" } });
  controller.abort();
  await assert.rejects(preview(), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 0);

  for ([status, code] of [
    [400, "invalid-assignment"], [404, "not-found"], [409, "stale-assignment"],
    [401, "unauthenticated"], [403, "forbidden"],
  ] as const) {
    controller = new AbortController();
    abort = status === 401 || status === 403;
    assert.deepEqual(await preview(), { ok: false, error: { status, code } });
  }
  for (status of [200, 409]) {
    controller = new AbortController();
    await assert.rejects(preview(), { name: "AbortError" });
  }
});
