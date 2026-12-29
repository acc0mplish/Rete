import assert from "node:assert/strict";
import test from "node:test";
import { inventory, readConsoleSession } from "../../management/inventory.ts";

const scopeRevision = "a".repeat(64);
const sessionRevision = "b".repeat(32);
const receivedAt = "2026-12-30T00:00:00.000Z";
const device = {
  id: "pc1", enrollment: { generation: 1 }, site: { id: "north" }, group: null,
  reportState: "normal", collectionOutage: null, lastReportAt: receivedAt,
  recentReports: [{ sequence: 2, receivedAt }],
  policyEvidence: { terminal: null, "clipboard.text-image": null },
};
const projection = {
  scopeRevision, organizationId: "org", deviceId: "pc1", generation: 1,
  siteId: "north", groupId: null, reportSequence: 2,
  issued: { version: 7, module: "terminal", action: "allow", issuedAt: Date.parse(receivedAt) - 1000,
    expiresAt: Date.parse(receivedAt) + 1000 },
  applied: { action: "allow", receivedAt, revocationSyncedAt: null },
  expiry: "current", revocation: "missing", risk: null,
};

test("device detail parses freshness against the confirmed console login and report binding", async t => {
  let role = "admin";
  let responseRevision = sessionRevision;
  let extension: unknown = projection;
  let row = device;
  let delayed: Promise<Response> | undefined;
  const mock = t.mock.method(globalThis, "fetch", async (path: string, options: RequestInit) => {
    const headers = { "X-Rete-Session-Revision": responseRevision, "X-Rete-Session-Remaining-Ms": "60000" };
    if (path === "/api/management/me") {
      return Response.json({ scopeRevision, organization: { id: "org" },
        principal: { role, id: role }, permissions: { organization: role === "admin", clients: true } }, { headers });
    }
    assert.equal(path, "/api/management/clients/pc1");
    assert.equal(new Headers(options.headers).get("X-Rete-Scope-Revision"), scopeRevision);
    return delayed ?? Response.json({ scopeRevision, device: row, policyFreshness: extension }, { headers });
  });
  const read = async (includePolicy?: true) => {
    const result = await inventory.getDevice("pc1", { scopeRevision, ...(includePolicy && { includePolicy }) });
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error("Expected ordinary detail");
    return result.data.device;
  };
  assert.equal((await read(true)).policyFreshness, undefined);
  assert.equal((await readConsoleSession()).result.ok, true);
  assert.deepEqual((await read(true)).policyFreshness, projection);
  assert.equal((await read(true)).policyEvidence?.terminal, null);

  for (const mutation of [
    { scopeRevision: "0".repeat(64) }, { organizationId: "other" }, { deviceId: "pc2" },
    { generation: 2 }, { siteId: "south" }, { groupId: "other" }, { reportSequence: 1 },
    { applied: { ...projection.applied, receivedAt: "2026-12-29T00:00:00.000Z" } },
    { issued: [] }, { risk: "policy_denied" },
  ]) {
    extension = { ...projection, ...mutation };
    assert.deepEqual(await read(true), device);
  }
  extension = undefined;
  assert.deepEqual(await read(true), device);

  extension = projection;
  responseRevision = "c".repeat(32);
  assert.deepEqual(await read(true), device);
  responseRevision = sessionRevision;
  row = { ...device, recentReports: [{ sequence: 1, receivedAt }] };
  extension = { ...projection, reportSequence: 1 };
  assert.equal((await read(true)).policyFreshness, undefined);

  row = device;
  const newer = { ...projection, issued: { ...projection.issued, version: 8 }, applied: null };
  extension = newer;
  assert.deepEqual((await read(true)).policyFreshness, newer);
  await readConsoleSession();
  for (const sequence of [2, 3]) {
    row = { ...device, recentReports: [{ sequence, receivedAt }] };
    extension = { ...projection, reportSequence: sequence };
    assert.deepEqual(await read(true), row);
  }
  extension = { ...newer, reportSequence: 3 };
  assert.equal((await read(true)).policyFreshness?.issued?.version, 8);
  extension = null;
  assert.deepEqual(await read(true), row);
  row = device;
  extension = projection;
  const enrolled = { ...device, enrollment: { generation: 2 }, site: { id: "south" },
    recentReports: [{ sequence: 1, receivedAt }] };
  const fresh = { ...projection, generation: 2, siteId: "south", reportSequence: 1,
    issued: { ...projection.issued, version: 1 } };
  row = enrolled;
  extension = fresh;
  assert.deepEqual((await read(true)).policyFreshness, fresh);
  await readConsoleSession();
  extension = { ...fresh, scopeRevision: "0".repeat(64), issued: { ...fresh.issued, version: 999 } };
  assert.deepEqual(await read(true), enrolled);
  for (const [generation, site] of [[1, "north"], [1, "south"], [2, "north"]] as const) {
    row = { ...device, site: { id: site }, enrollment: { generation }, recentReports: [{ sequence: 999, receivedAt }] };
    extension = { ...projection, siteId: site, generation, reportSequence: 999,
      issued: { ...projection.issued, version: 999 } };
    assert.deepEqual(await read(true), row);
  }
  row = { ...enrolled, id: "pc2" };
  extension = { ...fresh, deviceId: "pc2" };
  assert.equal((await inventory.getDevice("pc1", { scopeRevision, includePolicy: true })).ok, false);
  row = enrolled;
  extension = fresh;
  assert.deepEqual((await read(true)).policyFreshness, fresh);
  row = device;
  extension = projection;
  let resolveDetail!: (response: Response) => void;
  delayed = new Promise(resolve => { resolveDetail = resolve; });
  const oldRead = read(true);
  role = "viewer";
  await readConsoleSession();
  resolveDetail(Response.json({ scopeRevision, device, policyFreshness: projection },
    { headers: { "X-Rete-Session-Revision": sessionRevision } }));
  assert.deepEqual(await oldRead, device);
  delayed = undefined;
  assert.deepEqual(await read(true), device);
  row = { ...device, policyEvidence: undefined } as unknown as typeof device;
  assert.equal((await read()).policyFreshness, undefined);
  assert.ok(mock.mock.callCount() > 10);
});
