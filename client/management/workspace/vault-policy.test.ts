import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  canManageVaultPolicy, confirmsVaultPolicySave, createVaultPolicyTransport, readVaultPolicyResponse,
  sameVaultPolicySession, sortVaultPolicyAudit, VAULT_POLICY_ENDPOINT, VAULT_POLICY_FILENAME,
  vaultPolicyDocument, vaultPolicyFailureStatus, vaultPolicySessionKey, type VaultPolicySaveCommand,
  type VaultPolicyState,
} from "./vault-policy.ts";

const origin = "https://127.0.0.1:18443";
const url = origin + VAULT_POLICY_ENDPOINT;
const revision = "0123456789abcdef0123456789abcdef";
const at = 1_800_000_000_000;
const policy = { version: 1, revision: 2, onePassword: true, bitwarden: false } as const;
const audit = [
  { revision: 1, at: at - 1000, actor: "admin", onePassword: false, bitwarden: false },
  { revision: 2, at, actor: "admin", onePassword: true, bitwarden: false },
] as const;
const state = { policy, audit };
const headers = { "Content-Type": "application/json" };
const caller = () => new AbortController().signal;
const saveCommand = { action: "save", revision: 2, onePassword: false, bitwarden: true } as const;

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

function harness(t: TestContext, respond: () => Promise<Response>) {
  const calls: Array<{ input: unknown; init: RequestInit | undefined }> = [];
  const fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({ input, init });
    return respond();
  }) as unknown as typeof window.fetch;
  return { context: browser(t, fetch), calls };
}

function reply(body: BodyInit | null, options: { status?: number; headers?: HeadersInit; url?: string } = {}) {
  const response = new Response(body, { status: options.status ?? 200, headers: options.headers ?? headers });
  Object.defineProperty(response, "url", { value: options.url ?? url });
  return response;
}

test("readVaultPolicyResponse accepts the exact policy and audit shape and freezes it", () => {
  const result = readVaultPolicyResponse(state);
  assert.deepEqual(result, state);
  assert.ok(result);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.policy), true);
  assert.equal(Object.isFrozen(result.audit), true);
  assert.equal(Object.isFrozen(result.audit[0]), true);
  assert.deepEqual(readVaultPolicyResponse({ policy: { ...policy, revision: 1 }, audit: [] }),
    { policy: { ...policy, revision: 1 }, audit: [] });
  assert.deepEqual(readVaultPolicyResponse({ policy, audit: [] }), { policy, audit: [] });
});

test("readVaultPolicyResponse rejects malformed policy fields", () => {
  const invalid: unknown[] = [
    null, undefined, [], "policy", new Date(), {},
    { policy }, { audit }, { ...state, extra: true }, { policy, audit, [Symbol("extra")]: true },
    Object.assign(Object.create({ inherited: true }), state),
  ];
  for (const change of [
    { version: 0 }, { version: 2 }, { version: "1" }, { version: null },
    { revision: 0 }, { revision: -1 }, { revision: 1.5 }, { revision: "2" },
    { revision: Number.MAX_SAFE_INTEGER + 1 }, { revision: Number.NaN },
    { onePassword: 1 }, { onePassword: "true" }, { onePassword: null },
    { bitwarden: 0 }, { bitwarden: "false" }, { bitwarden: undefined },
  ]) invalid.push({ ...state, policy: { ...policy, ...change } });
  const missingPolicy = { version: 1, revision: 2, onePassword: true };
  invalid.push({ policy: missingPolicy, audit: [] });
  invalid.push({ policy: { ...policy, extra: true }, audit: [] });
  const accessor = { ...policy };
  let reads = 0;
  Object.defineProperty(accessor, "revision", { enumerable: true, configurable: true, get() { reads++; return 2; } });
  invalid.push({ policy: accessor, audit: [] });
  for (const value of invalid) assert.equal(readVaultPolicyResponse(value), null);
  assert.equal(reads, 0);
});

test("readVaultPolicyResponse rejects malformed audit rows and bounds", () => {
  const invalid: unknown[] = [
    { ...state, audit: null }, { ...state, audit: {} }, { ...state, audit: "admin" },
    { ...state, audit: [{ ...audit[0], extra: true }] }, { ...state, audit: [null] },
    { ...state, audit: [{ ...audit[0], revision: 0 }] },
    { ...state, audit: [{ ...audit[0], revision: 3 }] },
    { ...state, audit: [audit[0], audit[0]] },
    { ...state, audit: [{ ...audit[0], at: 0 }] },
    { ...state, audit: [{ ...audit[0], at: -1 }] },
    { ...state, audit: [{ ...audit[0], at: 1.5 }] },
    { ...state, audit: [{ ...audit[0], at: Number.NaN }] },
    { ...state, audit: [{ ...audit[0], at: 8_640_000_000_000_001 }] },
    { ...state, audit: [{ ...audit[0], actor: "" }] },
    { ...state, audit: [{ ...audit[0], actor: " admin" }] },
    { ...state, audit: [{ ...audit[0], actor: "admin\n" }] },
    { ...state, audit: [{ ...audit[0], actor: "a\u0007" }] },
    { ...state, audit: [{ ...audit[0], actor: "a".repeat(161) }] },
    { ...state, audit: [{ ...audit[0], onePassword: 1 }] },
    { ...state, audit: [{ ...audit[0], bitwarden: null }] },
    { ...state, audit: [{ ...audit[0], actor: 7 }] },
    { policy, audit: Array.from({ length: 501 }, (_, index) => ({
      revision: 1, at: at + index, actor: "admin", onePassword: true, bitwarden: false,
    })) },
  ];
  for (const value of invalid) assert.equal(readVaultPolicyResponse(value), null);
  const sparse: unknown[] = [];
  sparse.length = 1;
  assert.equal(readVaultPolicyResponse({ policy, audit: sparse }), null);
});

test("vault policy JSON is canonical and contains only the policy fields", () => {
  assert.equal(vaultPolicyDocument(policy),
    '{"version":1,"revision":2,"onePassword":true,"bitwarden":false}');
  assert.equal(vaultPolicyDocument({ version: 1, revision: 9, onePassword: false, bitwarden: true }),
    '{"version":1,"revision":9,"onePassword":false,"bitwarden":true}');
  assert.equal(VAULT_POLICY_FILENAME, "kr.co.klic.rete.vault.json");
  assert.deepEqual(sortVaultPolicyAudit(audit).map(entry => entry.revision), [2, 1]);
  assert.equal(sortVaultPolicyAudit(audit)[0].revision, 2);
});

test("save confirmation and failure statuses follow workspace authority", () => {
  assert.equal(confirmsVaultPolicySave(state, saveCommand), false);
  const updated: VaultPolicyState = {
    policy: { ...saveCommand, version: 1, revision: 3 },
    audit: [],
  };
  assert.equal(confirmsVaultPolicySave(updated, saveCommand), true);
  assert.equal(confirmsVaultPolicySave({ ...updated, policy: { ...updated.policy, revision: 2 } }, saveCommand), false);
  assert.equal(confirmsVaultPolicySave({ ...updated, policy: { ...updated.policy, bitwarden: false } }, saveCommand), false);
  for (const [status, expected] of [
    [401, "login"], [403, "denied"], [409, "conflict"], [410, "expired"], [400, "unavailable"], [undefined, "unavailable"],
  ] as const) {
    assert.equal(vaultPolicyFailureStatus(status === undefined ? new Error("x") : { status }), expected);
  }
});

test("transport posts same-origin JSON with session revision and no cookies in JavaScript", async t => {
  const { context, calls } = harness(t, async () => reply(JSON.stringify(state)));
  const transport = createVaultPolicyTransport(revision);
  assert.deepEqual(await transport.read(caller()), state);
  const updated = { policy: { ...policy, revision: 3, onePassword: false, bitwarden: true }, audit: [] };
  context.fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({ input, init });
    return reply(JSON.stringify(updated));
  }) as unknown as typeof window.fetch;
  assert.deepEqual(await transport.save(saveCommand, caller()), updated);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].input, url);
  assert.deepEqual(calls[0].init?.headers, {
    Accept: "application/json", "Content-Type": "application/json",
    "X-Rete-Workspace-Action": "vault-policy", "X-Rete-Session-Revision": revision,
  });
  assert.equal(calls[0].init?.body, '{"action":"read"}');
  assert.equal(calls[1].init?.body, '{"action":"save","revision":2,"onePassword":false,"bitwarden":true}');
  for (const { input, init } of calls) {
    assert.equal(input, url);
    assert.equal(init?.method, "POST");
    assert.equal(init?.credentials, "same-origin");
    assert.equal(init?.mode, "cors");
    assert.equal(init?.cache, "no-store");
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal instanceof AbortSignal);
    assert.equal(JSON.stringify(init?.headers).toLowerCase().includes("cookie"), false);
  }
});

test("transport rejects malformed saves, bad origins, redirects and non-200 responses", async t => {
  const { context, calls } = harness(t, async () => reply(JSON.stringify(state)));
  const transport = createVaultPolicyTransport(revision);
  for (const bad of [
    null, {}, { ...saveCommand, action: "read" }, { ...saveCommand, revision: 0 },
    { ...saveCommand, revision: 1.5 }, { ...saveCommand, onePassword: 1 },
    { ...saveCommand, extra: true },
  ]) {
    await assert.rejects(async () => transport.save(bad as unknown as VaultPolicySaveCommand, caller()), { status: 400 });
  }
  assert.equal(calls.length, 0);
  for (const [response, status] of [
    [reply("x", { status: 401, headers: {} }), 401],
    [reply("x", { status: 403, headers: {} }), 403],
    [reply("x", { status: 409, headers: {} }), 409],
    [reply("not json", { headers: { "Content-Type": "text/plain" } }), 0],
    [reply("{", {}), 0],
    [reply(JSON.stringify(state), { url: origin + "/elsewhere" }), 0],
  ] as const) {
    context.fetch = (async () => response) as unknown as typeof window.fetch;
    await assert.rejects(transport.read(caller()), { status });
  }
  context.isSecureContext = false;
  await assert.rejects(transport.read(caller()), { status: 0 });
  assert.throws(() => createVaultPolicyTransport("bad revision"), { status: 409 });
});

test("session helpers require an administrator and recheck the same workspace scope", () => {
  const session = {
    organization: { id: "synthetic-org", label: "합성 조직" },
    principal: { id: "admin", label: "합성 관리자", role: "admin" },
    permissions: { organization: true, clients: true },
    scopeRevision: revision,
    scope: { sites: [], groups: [], os: [] },
    syncedAt: "1970-01-01T00:00:00.000Z",
  };
  assert.equal(canManageVaultPolicy(session), true);
  assert.equal(canManageVaultPolicy({ ...session, permissions: { ...session.permissions, organization: false } }), false);
  assert.equal(canManageVaultPolicy({ ...session, principal: { ...session.principal, role: "viewer" } }), false);
  assert.equal(canManageVaultPolicy({ ...session, scopeRevision: "bad revision" }), false);
  assert.equal(sameVaultPolicySession(session, { ...session }), true);
  assert.equal(sameVaultPolicySession(session, { ...session, scopeRevision: revision.slice(1) }), false);
  assert.equal(sameVaultPolicySession(session, { ...session, principal: { ...session.principal, id: "other" } }), false);
  assert.equal(vaultPolicySessionKey(session), vaultPolicySessionKey({ ...session }));
  assert.notEqual(vaultPolicySessionKey(session),
    vaultPolicySessionKey({ ...session, organization: { ...session.organization, id: "other" } }));
});
