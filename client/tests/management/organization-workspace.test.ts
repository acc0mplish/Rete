import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { TeamCommand } from "../../management/organizationTeam/model.ts";
import { createWorkspaceAccess } from "../../management/workspace/access.ts";
import { createTeamTransport } from "../../management/workspace/teamTransport.ts";

const origin = "https://127.0.0.1:18443";
const url = origin + "/synthetic/organization/teams";
const command: TeamCommand = {
  organizationId: "synthetic-org", principalId: "admin", scopeRevision: "first", version: "v1",
  memberId: "viewer", action: "assign", teamId: "second",
};

function browser(t: TestContext, fetch: typeof window.fetch) {
  const context = { location: { origin }, origin, isSecureContext: true, fetch, top: {} };
  context.top = context;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { value: context, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
  return context;
}

function reply(body: BodyInit, status = 200, finalUrl = url, type = "application/json") {
  const response = new Response(body, { status, headers: { "Content-Type": type } });
  Object.defineProperty(response, "url", { value: finalUrl });
  return response;
}

function caller() {
  return new AbortController().signal;
}

test("uses fixed same-origin GET and POST with no-store and separate action headers", async t => {
  const calls: RequestInit[] = [];
  browser(t, async (input, options) => {
    assert.equal(input, url);
    assert.ok(options);
    calls.push(options);
    return reply('{"rows":[]}');
  });
  const transport = createTeamTransport();
  assert.deepEqual(await transport.load(caller()), { rows: [] });
  assert.deepEqual(await transport.save(command, caller()), { rows: [] });
  for (const call of calls) {
    assert.equal(call.cache, "no-store");
    assert.equal(call.mode, "cors");
    assert.equal(call.credentials, "same-origin");
    assert.equal(call.redirect, "error");
    assert.ok(call.signal instanceof AbortSignal);
  }
  assert.equal(calls[0]?.method, "GET");
  assert.equal(calls[0]?.body, undefined);
  assert.deepEqual(calls[0]?.headers, { Accept: "application/json", "X-Rete-Team-Action": "read" });
  assert.equal(calls[1]?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[1]?.body)), command);
  assert.deepEqual(calls[1]?.headers, {
    Accept: "application/json", "X-Rete-Team-Action": "change", "Content-Type": "application/json",
  });
});

test("rejects unsafe contexts, malformed commands and cancelled reads before fetch", async t => {
  const fetch = t.mock.fn(async () => reply("{}"));
  const context = browser(t, fetch);
  const transport = createTeamTransport();
  await assert.rejects(transport.save({ ...command, untrusted: true } as TeamCommand, caller()), { status: 400 });
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(transport.load(cancelled.signal), { status: 0 });
  context.location.origin = "http://127.0.0.1:18443";
  context.origin = context.location.origin;
  await assert.rejects(transport.load(caller()), { status: 0 });
  assert.throws(createTeamTransport, { status: 0 });
  assert.equal(fetch.mock.callCount(), 0);
});

test("preserves rejection status and refuses wrong URLs, non-JSON and oversized response bodies", async t => {
  let response = reply("{}", 403);
  browser(t, async () => response);
  const transport = createTeamTransport();
  await assert.rejects(transport.load(caller()), { status: 403 });
  for (const invalid of [reply("{}", 200, origin + "/elsewhere"), reply("{}", 200, url, "text/html"),
    reply(" ".repeat(256 * 1024 + 1))]) {
    response = invalid;
    await assert.rejects(transport.load(caller()), { status: 0 });
  }
});

function snapshots() {
  const checkedAt = Date.now();
  const identity = {
    organizationId: command.organizationId, principalId: command.principalId, scopeRevision: command.scopeRevision,
    checkedAt, directorySyncedAt: checkedAt,
  };
  return {
    team: { ...identity, version: "v1", canAssign: true, canEdit: true, teams: [], rows: [] },
    device: { ...identity, canExport: true, rows: [] },
  };
}

test("requires independent exact scope binding before opening", async () => {
  const { team, device } = snapshots();
  for (const mismatch of [{ ...device, scopeRevision: "second" }, { ...device, organizationId: "other" },
    { ...device, principalId: "viewer" }]) {
    let ended = 0;
    const access = createWorkspaceAccess(
      { load: async () => team, save: async () => team },
      { request: async () => mismatch },
      () => { ended++; },
    );
    await assert.rejects(access.open(), { status: 409 });
    assert.equal(ended, 1);
  }
});

test("one refusal aborts the other startup read before its response settles", async () => {
  let signal: AbortSignal | undefined;
  const { promise, resolve } = Promise.withResolvers<unknown>();
  const access = createWorkspaceAccess(
    { load: async () => { throw { status: 401 }; }, save: async () => null },
    { request: (_command, pendingSignal) => { signal = pendingSignal; return promise; } },
    () => {},
  );
  await assert.rejects(access.open(), { status: 401 });
  assert.equal(signal?.aborted, true);
  resolve(snapshots().device);
});

test("revocation or conflicting response aborts an already pending sibling and fences late results", async () => {
  for (const status of [401, 403, 409, 410]) {
    let ended = 0;
    let requestSignal: AbortSignal | undefined;
    const { promise, resolve } = Promise.withResolvers<unknown>();
    const { team, device } = snapshots();
    const access = createWorkspaceAccess(
      { load: async () => team, save: async () => { throw { status }; } },
      { request(request, signal) {
        if (request.action === "list") return Promise.resolve(device);
        requestSignal = signal;
        return promise;
      } },
      () => { ended++; },
    );
    const workspace = await access.open();
    const pending = workspace.devices.request({ action: "export" }, caller());
    const rejected = assert.rejects(pending, { name: "AbortError" });
    await assert.rejects(workspace.teams.save(command, caller()), { status });
    assert.equal(ended, 1);
    assert.equal(requestSignal?.aborted, true);
    resolve(device);
    await rejected;
    await assert.rejects(workspace.teams.load(caller()), { name: "AbortError" });
  }
});

test("a device scope change ends a pending team read", async () => {
  const { team, device } = snapshots();
  const { promise, resolve } = Promise.withResolvers<unknown>();
  let reads = 0;
  let ended = 0;
  const access = createWorkspaceAccess(
    { load: async () => ++reads === 1 ? team : promise, save: async () => team },
    { request: async action => action.action === "list" ? device : { ...device, scopeRevision: "next" } },
    () => { ended++; },
  );
  const workspace = await access.open();
  const pending = workspace.teams.load(caller());
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(workspace.devices.request({ action: "export" }, caller()), { status: 409 });
  assert.equal(ended, 1);
  resolve(team);
  await rejected;
});

test("the earlier directory deadline ends both transports", async t => {
  const now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  const { team, device } = snapshots();
  let ended = 0;
  const access = createWorkspaceAccess(
    { load: async () => team, save: async () => team },
    { request: async () => ({ ...device, directorySyncedAt: now - (5 * 60 * 1000 - 1) }) },
    () => { ended++; },
  );
  const workspace = await access.open();
  assert.equal(access.checkExpiry(), 1);
  t.mock.reset();
  t.mock.method(Date, "now", () => now + 1);
  assert.equal(access.checkExpiry(), 0);
  assert.equal(ended, 1);
  await assert.rejects(workspace.teams.load(caller()), { name: "AbortError" });
});
