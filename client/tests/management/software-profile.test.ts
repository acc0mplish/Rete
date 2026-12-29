import assert from "node:assert/strict";
import test from "node:test";
import type { ManagementSession } from "../../src/components/management/contracts.ts";
import { canOpenSoftwarePreview } from "../../src/components/management/softwareProfile.ts";

test("software preview needs the server capability, both permissions and a current admin login", () => {
  const account = {
    principal: { role: "admin" },
    permissions: { clients: true, organization: true },
    softwarePreviewSupported: true,
  } as ManagementSession;
  const login = "a".repeat(32);
  assert.equal(canOpenSoftwarePreview(account, login), true);
  for (const denied of [
    null,
    { ...account, softwarePreviewSupported: undefined },
    { ...account, principal: { ...account.principal, role: "viewer" as const } },
    { ...account, permissions: { ...account.permissions, clients: false } },
    { ...account, permissions: { ...account.permissions, organization: false } },
  ]) {
    assert.equal(canOpenSoftwarePreview(denied, login), false);
  }
  for (const invalid of [undefined, null, "", "A".repeat(32), "a".repeat(31)]) {
    assert.equal(canOpenSoftwarePreview(account, invalid), false);
  }
});
