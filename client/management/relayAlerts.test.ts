import assert from "node:assert/strict";
import { test } from "node:test";
import type { RelayAlertSummary } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const getRelayAlerts = inventory.getRelayAlerts!;
const asOf = "2026-12-29T12:00:00.000Z";
const first = { pool: 1, affected: 1, lastAt: "2026-12-29T11:55:00.001Z" };
const second = { pool: 65_535, affected: Number.MAX_SAFE_INTEGER, lastAt: asOf };
const summary = { scopeRevision: "scope", asOf, items: [first, second] } satisfies RelayAlertSummary;
const request = { scopeRevision: summary.scopeRevision, signal: new AbortController().signal };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("relay alerts use a scoped GET without query or body", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) =>
    Response.json(summary));
  assert.deepEqual(await getRelayAlerts(request), { ok: true, data: summary });
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, "/api/management/relay-alerts");
  assert.deepEqual(options, {
    credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
    signal: request.signal,
    headers: new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": request.scopeRevision }),
  });
});

test("relay alerts accept an empty summary and forbid a different scope revision", async t => {
  const empty = { ...summary, items: [] };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(empty));
  assert.deepEqual(await getRelayAlerts(request), { ok: true, data: empty });
  fetch.mock.mockImplementation(async () => Response.json({ ...empty, scopeRevision: "other-scope" }));
  assert.deepEqual(await getRelayAlerts(request), { ok: false, error: { status: 403, code: "forbidden" } });
});

test("relay alerts reject malformed responses, unsorted pools, and timestamps outside the window", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const invalid of [
    null, [], { ...summary, siteId: "site" }, { ...summary, scopeRevision: "" },
    { ...summary, scopeRevision: 1 }, { ...summary, scopeRevision: " scope " },
    { ...summary, asOf: "2026-12-29T12:00:00Z" }, { ...summary, asOf: "2026-02-30T12:00:00.000Z", items: [] },
    { ...summary, items: null }, { ...summary, items: [null] },
    { ...summary, items: [second, first] }, { ...summary, items: [first, first] },
    { ...summary, items: [{ pool: 1, affected: 1 }] },
    ...[
      { address: "relay.example" }, { pool: 0 }, { pool: 65_536 }, { pool: 1.5 }, { pool: "1" },
      { affected: 0 }, { affected: -1 }, { affected: 1.5 }, { affected: "1" },
      { affected: Number.MAX_SAFE_INTEGER + 1 }, { lastAt: "2026-12-29T11:55:00.000Z" },
      { lastAt: "2026-12-29T12:00:00.001Z" }, { lastAt: "2026-12-29T12:00:00+00:00" },
    ].map(change => ({ ...summary, items: [{ ...first, ...change }] })),
  ]) {
    body = invalid;
    assert.deepEqual(await getRelayAlerts(request), unavailable, JSON.stringify(invalid));
  }
});

test("relay alerts preserve access errors and reject canceled success", async t => {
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
    assert.deepEqual(await getRelayAlerts({ ...request, signal: controller.signal }), {
      ok: false, error: { status, code },
    });
    assert.equal(canceled, true);
  }
  controller = new AbortController();
  response = Response.json(summary);
  await assert.rejects(getRelayAlerts({ ...request, signal: controller.signal }), { name: "AbortError" });
  const calls = fetch.mock.callCount();
  await assert.rejects(getRelayAlerts({ ...request, signal: controller.signal }), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), calls);
});
