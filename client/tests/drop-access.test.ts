import assert from "node:assert/strict";
import { test } from "node:test";
import { dropApprovalBlock, dropBlock, type DropAccess } from "../src/lib/drop-access.ts";
import { syntheticDropSelection } from "../src/lib/drop-selection.ts";
import { RELAY_FILE_LIMIT } from "../src/lib/transfer-eligibility.ts";

const access: DropAccess = {
  enabled: true, platform: "web", sessionEpoch: "synthetic-1", direction: "upload", route: "direct",
  directions: { upload: true, download: true }, negotiated: { clipboard: false, independent: true },
  filePolicy: "allow",
};
const selection = syntheticDropSelection([1, 2]);

test("live option, connectivity, direction, policy, negotiation and relay limit gate drops", () => {
  assert.equal(dropBlock(access, selection), null);
  assert.equal(dropBlock({ ...access, enabled: false }), "disabled");
  assert.equal(dropBlock({ ...access, sessionEpoch: null }), "disconnected");
  assert.equal(dropBlock({ ...access, directions: { upload: false, download: true } }), "direction");
  assert.equal(dropBlock({ ...access, filePolicy: "downloadOnly" }), "policy");
  assert.equal(dropBlock({ ...access, filePolicy: "downloadOnly", direction: "download" }), null);
  assert.equal(dropBlock({ ...access, negotiated: { clipboard: true, independent: false } }), "unsupported");
  const large = syntheticDropSelection([RELAY_FILE_LIMIT, 1]);
  assert.equal(dropBlock({ ...access, route: "relay" }, large), "relayLimit");
  assert.equal(dropBlock(access, large), null);
});

test("approval cannot cross connection, platform, direction, route or policy changes", () => {
  assert.equal(dropApprovalBlock(access, { ...access }, selection), null);
  for (const change of [{ sessionEpoch: "synthetic-2" }, { platform: "desktop" },
    { direction: "download" }, { route: "relay" }] as const) {
    assert.equal(dropApprovalBlock(access, { ...access, ...change }, selection), "contextChanged");
  }
  assert.equal(dropApprovalBlock(access, { ...access, filePolicy: "deny" }, selection), "policy");
  const download = { ...access, direction: "download" } as const;
  assert.equal(dropApprovalBlock(download, { ...download, filePolicy: "downloadOnly" }, selection),
    "contextChanged");
});
