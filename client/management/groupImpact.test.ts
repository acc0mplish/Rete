import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const targets = ["pc1", "pc2"].map(id => ({ id, editVersion: "a".repeat(64) }));
const body = { targets, group: "Café" };
const scopeRevision = "scope";
const zero = { inventory: 0, policy: 0, watches: 0 };
const after = { inventory: 20, policy: 10, watches: 2 };
const items = [
  { ...targets[0], before: zero, changed: true },
  { ...targets[1], before: after, changed: false },
];
const page = { scopeRevision, asOf: "2026-12-27T00:03:00.000Z", siteId: "서울 1", group: body.group, after, items };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const invalid = { ok: false, error: { status: 400, code: "invalid-assignment" } };

test("group impact posts normalized scoped targets and validates every response field", async t => {
  const request = { scopeRevision, signal: new AbortController().signal };
  const preview = inventory.previewGroupImpact!;
  let payload: unknown = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(payload));
  assert.deepEqual(await preview(body, request), { ok: true, data: page });
  assert.deepEqual(fetch.mock.calls[0].arguments, ["/api/management/group-impact", {
    credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
    method: "POST", referrerPolicy: "strict-origin", signal: request.signal,
    headers: { Accept: "application/json", "Content-Type": "application/json", "X-Rete-Scope-Revision": scopeRevision },
    body: JSON.stringify(body),
  }]);

  for (const group of ["", " Café", "Cafe\u0301", "a\u0080", "\ud800", "😀".repeat(65)]) {
    assert.deepEqual(await preview({ targets, group }, request), invalid);
  }
  for (const invalidTargets of [[], [targets[0], targets[0]], [{ ...targets[0], id: "pc/1" }],
    [{ ...targets[0], editVersion: "bad" }], [{ ...targets[0], extra: true }],
    Array.from({ length: 101 }, (_, index) => ({ ...targets[0], id: String(index) }))]) {
    assert.deepEqual(await preview({ ...body, targets: invalidTargets }, request), invalid);
  }
  const extraBody = { ...body, extra: true };
  assert.deepEqual(await preview(extraBody, request), invalid);
  assert.equal(fetch.mock.callCount(), 1);

  for (payload of [
    null, { ...page, extra: true }, { ...page, scopeRevision: "other" },
    { ...page, asOf: "2026-02-30T00:03:00.000Z" }, { ...page, asOf: "2026-12-27T00:03:00Z" },
    { ...page, siteId: " " }, { ...page, group: "Cafe\u0301" },
    { ...page, items: [...items].reverse() }, { ...page, items: [items[0]] },
    ...[{ id: "pc3" }, { editVersion: "b".repeat(64) }, { changed: 0 }, { extra: true },
      { changed: false }, { before: { ...zero, inventory: 33 } }].map(change => ({
      ...page, items: [{ ...items[0], ...change }, items[1]],
    })),
    ...[{ inventory: 21 }, { policy: 0.5 }, { watches: -1 }, { watches: "2" },
      { extra: 0 }].map(change => ({ ...page, after: { ...after, ...change } })),
  ]) {
    assert.deepEqual(await preview(body, request), unavailable);
  }

  for (const siteId of ["a/b", "  한글/🧪  "]) {
    payload = { ...page, siteId };
    assert.deepEqual(await preview(body, request), { ok: true, data: payload });
  }

  payload = { ...page, group: null, items: [{ ...items[0], before: after }, { ...items[1], before: zero }] };
  assert.deepEqual(await preview({ targets, group: null }, request), unavailable);
  payload = { ...payload, after: zero };
  assert.deepEqual(await preview({ targets, group: null }, request), { ok: true, data: payload });
});

test("group impact preserves late authorization errors and discards other aborted responses", async t => {
  let status = 400;
  let code = "invalid-assignment";
  let abort = false;
  let controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    if (abort) controller.abort();
    return status === 401 || status === 403
      ? new Response("malformed", { status })
      : Response.json(status === 200 ? page : { code }, { status });
  });
  const preview = () => inventory.previewGroupImpact!(body, { scopeRevision, signal: controller.signal });
  for ([status, code] of [
    [400, "invalid-assignment"], [409, "stale-assignment"], [404, "not-found"],
    [401, "unauthenticated"], [403, "forbidden"],
  ] as const) {
    controller = new AbortController();
    abort = status === 401 || status === 403;
    assert.deepEqual(await preview(), { ok: false, error: { status, code } });
  }
  controller = new AbortController();
  abort = false;
  for (status of [400, 404, 409, 502]) {
    code = "unexpected";
    assert.deepEqual(await preview(), unavailable);
  }
  abort = true;
  for (status of [200, 409]) {
    controller = new AbortController();
    await assert.rejects(preview(), { name: "AbortError" });
  }
});
