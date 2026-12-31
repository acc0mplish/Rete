import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  changeReport, inspectReport, type ReportObservation,
} from "../../management/organizationReportControl/synthetic/transport.ts";

const origin = "https://127.0.0.1:18443";
const url = origin + "/synthetic/organization/report-control";
const observation: ReportObservation = {
  organizationId: "synthetic-org", deviceId: "synthetic-device", scopeRevision: "a".repeat(32),
  generation: 4, suspended: false, revision: "b".repeat(64),
};
const binding = {
  organizationId: observation.organizationId, deviceId: observation.deviceId,
  scopeRevision: observation.scopeRevision,
};
const receipt = { ...observation, suspended: true, revision: "c".repeat(64) };
const marker = "synthetic-private-diagnostic";

function browser(t: TestContext, handler: typeof fetch) {
  const fetchMock = t.mock.method(globalThis, "fetch", handler);
  const location = new URL("/console/", origin);
  const window = { location, origin, isSecureContext: true, fetch: fetchMock, get top() { return this; } };
  for (const [name, value] of Object.entries({ window, document: { baseURI: location.href } })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  return fetchMock;
}

function reply(body: BodyInit | null, status = 200, headers: Record<string, string> = {}) {
  const response = new Response(body, {
    status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
  Object.defineProperty(response, "url", { value: url });
  return response;
}

async function rejectsStatus(pending: Promise<unknown>, status: number) {
  await assert.rejects(pending, (error: unknown) => {
    assert.deepEqual(error, { status });
    assert.deepEqual(Reflect.ownKeys(error as object), ["status"]);
    return true;
  });
}

test("rejects responses for another organization, device or login scope", async t => {
  for (const [label, mismatch] of [
    ["organization", { organizationId: "other-org" }],
    ["device", { deviceId: "other-device" }],
    ["login scope", { scopeRevision: "e".repeat(32) }],
  ] as const) {
    await t.test(label, async subtest => {
      const results = [{ ...observation, ...mismatch }, { ...receipt, ...mismatch }];
      const fetchMock = browser(subtest, async () => reply(JSON.stringify(results.shift())));
      const { signal } = new AbortController();
      await rejectsStatus(inspectReport(binding, signal), 503);
      assert.equal(fetchMock.mock.callCount(), 1);
      await rejectsStatus(changeReport("suspend", observation, signal), 503);
      assert.equal(fetchMock.mock.callCount(), 2);
    });
  }
});

test("rejects invalid report fields in either success response", async t => {
  const cases: [string, object][] = [
    ["missing field", { suspended: undefined }],
    ["nonboolean suspended", { suspended: "true" }],
    ["invalid scope", { scopeRevision: "A".repeat(32) }],
    ["short revision", { revision: "b".repeat(63) }],
    ["uppercase revision", { revision: "B".repeat(64) }],
    ["nonhex revision", { revision: "g".repeat(64) }],
    ["extra field", { diagnostic: marker }],
    ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "4"].map(
      (generation): [string, object] => [`generation ${JSON.stringify(generation)}`, { generation }],
    ),
  ];
  for (const [label, invalid] of cases) {
    await t.test(label, async subtest => {
      const results = [{ ...observation, ...invalid }, { ...receipt, ...invalid }];
      const fetchMock = browser(subtest, async () => reply(JSON.stringify(results.shift())));
      const { signal } = new AbortController();
      await rejectsStatus(inspectReport(binding, signal), 503);
      await rejectsStatus(changeReport("suspend", observation, signal), 503);
      assert.equal(fetchMock.mock.callCount(), 2);
    });
  }
});

test("write receipt must preserve generation, advance revision and match the action", async t => {
  const cases = [
    ["different valid generation", "suspend", observation, { ...receipt, generation: 5 }],
    ["unchanged revision", "suspend", observation, { ...receipt, revision: observation.revision }],
    ["still active after suspend", "suspend", observation, { ...receipt, suspended: false }],
    ["still suspended after resume", "resume", receipt, { ...receipt, revision: "d".repeat(64) }],
  ] as const;
  for (const [label, action, prior, result] of cases) {
    await t.test(label, async subtest => {
      const fetchMock = browser(subtest, async () => reply(JSON.stringify(result)));
      await rejectsStatus(changeReport(action, prior, new AbortController().signal), 503);
      assert.equal(fetchMock.mock.callCount(), 1);
    });
  }
});

test("rejects malformed, oversized and noncanonical successful response bodies", async t => {
  const canonical = JSON.stringify(observation);
  const outOfOrder = JSON.stringify({ ...binding, suspended: false, generation: 4,
    revision: observation.revision });
  const bytes = new TextEncoder().encode(canonical);
  const cases: [string, BodyInit | null, Record<string, string>?][] = [
    ["empty body", null],
    ["broken JSON", "{"],
    ["array", "[" + canonical + "]"],
    ["wrong media type", canonical, { "Content-Type": "text/plain" }],
    ["missing no-store", canonical, { "Cache-Control": "public" }],
    ["invalid length", canonical, { "Content-Length": "invalid" }],
    ["oversized declared length", canonical, { "Content-Length": "1000000" }],
    ["oversized body", canonical + " ".repeat(64 * 1024)],
    ["whitespace", canonical + "\n"],
    ["reordered keys", outOfOrder],
    ["duplicate key", canonical.slice(0, -1) + ',"suspended":false}'],
    ["noncanonical number", canonical.replace('"generation":4', '"generation":4e0')],
    ["UTF-8 BOM", new Uint8Array([0xef, 0xbb, 0xbf, ...bytes])],
    ["invalid UTF-8", new Uint8Array([...bytes, 0xc3])],
  ];
  for (const [label, body, headers] of cases) {
    await t.test(label, async subtest => {
      const fetchMock = browser(subtest, async () => reply(body, 200, headers));
      await rejectsStatus(inspectReport(binding, new AbortController().signal), 503);
      assert.equal(fetchMock.mock.callCount(), 1);
    });
  }
});

test("aborting during body delivery rejects a valid late receipt", async t => {
  const caller = new AbortController();
  const bytes = new TextEncoder().encode(JSON.stringify(receipt));
  let reads = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      reads++;
      controller.enqueue(bytes);
      controller.close();
      caller.abort(new Error(marker));
    },
  }, { highWaterMark: 0 });
  const fetchMock = browser(t, async () => reply(body));
  await rejectsStatus(changeReport("suspend", observation, caller.signal), 503);
  assert.equal(reads, 1);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("classifies only allowed HTTP errors and never exposes error bodies", async t => {
  for (const status of [400, 401, 403, 404, 409, 503, 201, 302, 418, 429, 500]) {
    await t.test(String(status), async subtest => {
      const denial = '{"error":"report-control-denied"}';
      const bodies = [
        denial,
        JSON.stringify({ status: 401, diagnostic: marker }),
        "{" + marker,
        denial + "\n",
        JSON.stringify({ error: marker.repeat(4096) }),
      ];
      const fetchMock = browser(subtest, async () => reply(bodies.shift()!, status));
      const expected = [400, 401, 403, 404, 409, 503].includes(status) ? status : 503;
      const { signal } = new AbortController();
      for (let call = 1; call <= 5; call++) {
        await rejectsStatus(changeReport("suspend", observation, signal), expected);
        assert.equal(fetchMock.mock.callCount(), call);
      }
    });
  }
});
