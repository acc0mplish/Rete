import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const getRelayIncidents = inventory.getRelayIncidents!;
const asOf = "2026-12-29T12:00:00.000Z";
const first = {
  pool: 1, affected: 15, failed: 1, confirming: 2, unknown: 3, outage: 4, suspended: 5,
  lastFailureAt: "2026-12-20T11:55:00.001Z",
};
const max = Number.MAX_SAFE_INTEGER;
const last = {
  pool: 65_535, affected: max, failed: 0, confirming: 0, unknown: 0, outage: 0, suspended: max,
  lastFailureAt: asOf,
};
const summary = { scopeRevision: "scope", asOf, items: [first, last] };
const request = { scopeRevision: summary.scopeRevision, signal: new AbortController().signal };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("relay incidents use a scoped GET without query or body", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) =>
    Response.json(summary));
  assert.deepEqual(await getRelayIncidents(request), { ok: true, data: summary });
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, "/api/management/relay-incidents");
  assert.deepEqual(options, {
    credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
    signal: request.signal,
    headers: new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": request.scopeRevision }),
  });
});

test("relay incidents accept an empty summary and reject a different scope revision", async t => {
  const empty = { ...summary, items: [] };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(empty));
  assert.deepEqual(await getRelayIncidents(request), { ok: true, data: empty });
  fetch.mock.mockImplementation(async () => Response.json({ ...empty, scopeRevision: "other-scope" }));
  assert.deepEqual(await getRelayIncidents(request), { ok: false, error: { status: 403, code: "forbidden" } });
});

test("relay incidents reject malformed, out-of-range, or inconsistent summaries", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const withItem = (change: Record<string, unknown>) => ({ ...summary, items: [{ ...first, ...change }] });
  const statuses = ["failed", "confirming", "unknown", "outage", "suspended"] as const;
  for (const invalid of [
    null, [], { ...summary, siteId: "site" }, { ...summary, scopeRevision: undefined },
    { ...summary, scopeRevision: "" }, { ...summary, scopeRevision: 1 }, { ...summary, scopeRevision: " scope " },
    { ...summary, asOf: "2026-12-29T12:00:00Z" },
    { ...summary, asOf: "2026-02-30T12:00:00.000Z", items: [] },
    { ...summary, items: null }, { ...summary, items: [null] },
    { ...summary, items: [last, first] }, { ...summary, items: [first, first] },
    { ...summary, items: [{ ...last, failed: 1 }] },
    withItem({ address: "relay.example" }),
    ...[0, 65_536, 1.5, "1"].map(pool => withItem({ pool })),
    ...[0, -1, 1.5, "15", 14, 16, max + 1].map(affected => withItem({ affected })),
    withItem({ affected: 0, failed: 0, confirming: 0, unknown: 0, outage: 0, suspended: 0 }),
    ...statuses.flatMap(status => [undefined, -1, 1.5, String(first[status]), max + 1]
      .map(value => withItem({ [status]: value }))),
    withItem({ failed: -1, confirming: 4 }),
    withItem({ failed: 1.5, confirming: 1.5 }),
    ...[undefined, "2026-12-29T12:00:00.001Z", "2026-12-20T12:00:00.000+00:00",
      "2026-12-20T12:00:00Z", "2026-02-30T12:00:00.000Z"].map(lastFailureAt => withItem({ lastFailureAt })),
  ]) {
    body = invalid;
    assert.deepEqual(await getRelayIncidents(request), unavailable, JSON.stringify(invalid));
  }
});

test("relay incidents preserve access errors and reject canceled success", async t => {
  let controller = new AbortController();
  let response: Response;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return response;
  });
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    let canceled = false;
    response = new Response(new ReadableStream({ cancel() { canceled = true; } }), { status });
    assert.deepEqual(await getRelayIncidents({ ...request, signal: controller.signal }), {
      ok: false, error: { status, code },
    });
    assert.equal(canceled, true);
  }
  controller = new AbortController();
  response = Response.json(summary);
  await assert.rejects(getRelayIncidents({ ...request, signal: controller.signal }), { name: "AbortError" });
  const calls = fetch.mock.callCount();
  await assert.rejects(getRelayIncidents({ ...request, signal: controller.signal }), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), calls);
});
