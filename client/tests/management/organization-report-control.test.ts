import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  changeReport, inspectReport, type ReportBinding, type ReportObservation,
} from "../../management/organizationReportControl/synthetic/transport.ts";
const origin = "https://127.0.0.1:18443";
const path = "/synthetic/organization/report-control";
const binding: ReportBinding = {
  organizationId: "synthetic-org", deviceId: "synthetic-device", scopeRevision: "a".repeat(32),
};
const prior: ReportObservation = {
  ...binding, generation: 4, suspended: false, revision: "b".repeat(64),
};
const suspended = { ...prior, suspended: true, revision: "c".repeat(64) };
const resumed = { ...prior, revision: "d".repeat(64) };
const marker = "synthetic-private-diagnostic";
function browser(t: TestContext, handler: typeof fetch, config: {
  page?: string; baseURI?: string; windowOrigin?: string; secure?: boolean;
} = {}) {
  const fetchMock = t.mock.method(globalThis, "fetch", handler);
  const location = new URL(config.page ?? origin + "/console/");
  const window = {
    location, origin: config.windowOrigin ?? location.origin,
    isSecureContext: config.secure ?? true, fetch: fetchMock, get top() { return this; },
  };
  const document = { baseURI: config.baseURI ?? location.href };
  for (const [name, value] of Object.entries({ window, document })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  return fetchMock;
}
function reply(body: unknown, status = 200, url = origin + path, redirected = false) {
  const response = new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
  Object.defineProperties(response, { url: { value: url }, redirected: { value: redirected } });
  return response;
}
async function rejectsStatus(pending: Promise<unknown>, status: number) {
  await assert.rejects(pending, (error: unknown) => {
    assert.deepEqual(error, { status });
    assert.deepEqual(Reflect.ownKeys(error as object), ["status"]);
    return true;
  });
}
test("sends exactly one canonical same-origin POST per explicit report operation", async t => {
  const replies = [prior, suspended, resumed];
  const fetchMock = browser(t, async () => reply(replies.shift()!));
  const { signal } = new AbortController();
  const unordered = {
    scopeRevision: binding.scopeRevision, deviceId: binding.deviceId,
    organizationId: binding.organizationId,
  };
  assert.deepEqual(await inspectReport(unordered, signal), prior);
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(await changeReport("suspend", {
    revision: prior.revision, suspended: false, generation: prior.generation, ...unordered,
  }, signal), suspended);
  assert.equal(fetchMock.mock.callCount(), 2);
  assert.deepEqual(await changeReport("resume", suspended, signal), resumed);
  assert.equal(fetchMock.mock.callCount(), 3);

  const canonical = '{"organizationId":"synthetic-org","deviceId":"synthetic-device",' +
    '"scopeRevision":"' + binding.scopeRevision + '"';
  for (const [index, action, suffix] of [
    [0, "inspect", "}"],
    [1, "suspend", ',"revision":"' + prior.revision + '"}'],
    [2, "resume", ',"revision":"' + suspended.revision + '"}'],
  ] as const) {
    const [input, options] = fetchMock.mock.calls[index]!.arguments;
    assert.ok(typeof input === "string" || input instanceof URL);
    assert.equal(new URL(input, origin).href, origin + path);
    assert.ok(options);
    assert.equal(options.method, "POST");
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.signal.aborted, false);
    assert.equal(options.body, canonical + suffix);
    const headers = new Headers(options.headers);
    assert.equal(headers.get("content-type"), "application/json");
    assert.equal(headers.get("x-rete-report-action"), action);
    assert.ok([...headers.keys()].every(name =>
      ["accept", "content-type", "x-rete-report-action"].includes(name)));
  }
});

test("invalid configuration cannot fetch or write", async t => {
  for (const [name, config] of [
    ["plain HTTP", { page: "http://127.0.0.1:18443/console/" }],
    ["insecure context", { secure: false }],
    ["substituted origin", { windowOrigin: "https://foreign.invalid" }],
    ["foreign base URI", { baseURI: "https://foreign.invalid/console/" }],
  ] as const) {
    await t.test(name, async subtest => {
      const fetchMock = browser(subtest, async () => reply(prior), config);
      const { signal } = new AbortController();
      await rejectsStatus(inspectReport(binding, signal), 503);
      await rejectsStatus(changeReport("suspend", prior, signal), 503);
      assert.equal(fetchMock.mock.callCount(), 0);
    });
  }
});

test("rejects malformed actions, bindings and observations before fetching", async t => {
  const fetchMock = browser(t, async () => reply(prior));
  const { signal } = new AbortController();
  for (const invalid of [
    { organizationId: "" }, { deviceId: "../other" }, { scopeRevision: "A".repeat(32) },
  ]) {
    await rejectsStatus(inspectReport({ ...binding, ...invalid }, signal), 400);
    await rejectsStatus(changeReport("suspend", { ...prior, ...invalid }, signal), 400);
  }
  for (const invalid of [
    { revision: "B".repeat(64) }, { revision: "" }, { generation: 0 },
    { suspended: "false" as unknown as boolean },
  ]) {
    await rejectsStatus(changeReport("suspend", { ...prior, ...invalid }, signal), 400);
  }
  await rejectsStatus(changeReport("inspect" as "suspend", prior, signal), 400);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("rejects invalid report transitions before fetching", async t => {
  const fetchMock = browser(t, async () => reply(prior));
  const { signal } = new AbortController();
  await rejectsStatus(changeReport("suspend", suspended, signal), 400);
  assert.equal(fetchMock.mock.callCount(), 0);
  await rejectsStatus(changeReport("resume", prior, signal), 400);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("missing or substituted login cannot yield an observation or a write receipt", async t => {
  for (const status of [401, 403]) {
    await t.test(String(status), async subtest => {
      const fetchMock = browser(subtest, async () => reply({ error: "report-control-denied" }, status));
      const { signal } = new AbortController();
      await rejectsStatus(inspectReport(binding, signal), status);
      assert.equal(fetchMock.mock.callCount(), 1);
      await rejectsStatus(changeReport("suspend", prior, signal), status);
      assert.equal(fetchMock.mock.callCount(), 2);
      const actions = fetchMock.mock.calls.map(call =>
        new Headers(call.arguments[1]?.headers).get("x-rete-report-action"));
      assert.deepEqual(actions, ["inspect", "suspend"]);
    });
  }
});

test("rejects same-URL redirects, wrong response origins and wrong paths", async t => {
  for (const [url, redirected] of [
    [origin + path, true], ["https://foreign.invalid" + path, false],
    [origin + path + "?extra=1", false], [origin + "/other", false],
  ] as const) {
    await t.test(url, async subtest => {
      const fetchMock = browser(subtest, async () => reply(suspended, 200, url, redirected));
      await rejectsStatus(changeReport("suspend", prior, new AbortController().signal), 503);
      assert.equal(fetchMock.mock.callCount(), 1);
    });
  }
});

test("pre-aborted requests never fetch", async t => {
  const fetchMock = browser(t, async () => reply(prior));
  const controller = new AbortController();
  controller.abort(new Error(marker));
  await rejectsStatus(inspectReport(binding, controller.signal), 503);
  await rejectsStatus(changeReport("suspend", prior, controller.signal), 503);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("discards a late successful write after caller or timeout abort", async t => {
  for (const source of ["caller", "timeout"] as const) {
    await t.test(source, async subtest => {
      const caller = new AbortController();
      const timeout = new AbortController();
      subtest.mock.method(AbortSignal, "timeout", () => timeout.signal);
      let forwarded: AbortSignal | null | undefined;
      const fetchMock = browser(subtest, async (_input, options) => {
        forwarded = options?.signal;
        (source === "caller" ? caller : timeout).abort(new Error(marker));
        return reply(suspended);
      });
      await rejectsStatus(changeReport("suspend", prior, caller.signal), 503);
      assert.equal(forwarded?.aborted, true);
      assert.equal(fetchMock.mock.callCount(), 1);
    });
  }
});

test("a fetch rejection is sanitized and never retried", async t => {
  const fetchMock = browser(t, async () => { throw new Error(marker); });
  await rejectsStatus(changeReport("suspend", prior, new AbortController().signal), 503);
  assert.equal(fetchMock.mock.callCount(), 1);
});
