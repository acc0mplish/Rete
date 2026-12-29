import assert from "node:assert/strict";
import { test } from "node:test";
import type { DropAccess } from "../src/lib/drop-access.ts";
import { RELAY_FILE_LIMIT } from "../src/lib/transfer-eligibility.ts";
import { describeFolder, folderBlock, sameFolderContext } from "../src/lib/transfer-folder.ts";

const access: DropAccess = {
  enabled: true, platform: "web", sessionEpoch: "sample-session",
  directions: { upload: true, download: true }, direction: "upload", route: "relay",
  filePolicy: "allow", negotiated: { independent: true, clipboard: true },
};
const file = (name: string, webkitRelativePath = "", size = 1) => ({ name, size, webkitRelativePath });

test("preserves one folder hierarchy and keeps metadata separate from the source", () => {
  const selection = describeFolder([
    file("a", "root/a"), file("b", "root/sub/b", 3), file("c", "root/sub/c", 0),
  ], "folder");
  assert.deepEqual(selection?.files.map(({ path }) => path), [["root", "a"], ["root", "sub", "b"], ["root", "sub", "c"]]);
  assert.equal(selection?.bytes, 4);
  assert.ok(selection?.files.every((entry) => Object.keys(entry).sort().join("/") === "origin/path/size"));
  assert.deepEqual(describeFolder([file("a"), file("b")], "files")?.files.map(({ path }) => path), [["a"], ["b"]]);
});

test("rejects incomplete, mixed, unsafe, duplicate and prefix paths atomically", () => {
  for (const path of ["", "a", "/root/a", "root//a", "root/../a", "root/./a", "root/C:/a",
    "root\\other/a", "root/NUL/a", "root/trailing./a", "root/\u202e/a", "root/other"]) {
    assert.equal(describeFolder([file("a", path)], "folder"), null, path);
  }
  for (const paths of [
    ["root/a", "other/b"], ["root/a", "root/a"], ["root/a", "root/a/b"], ["root/a/b", "root/a"],
    ["root/A", "root/a"], ["root/Sub/a", "root/sub/b"], ["root/é", "root/e\u0301"],
  ]) {
    assert.equal(describeFolder(paths.map((path) => file(path.split("/").at(-1)!, path)), "folder"), null);
  }
  assert.equal(describeFolder([file("a"), file("a")], "files"), null);
  assert.equal(describeFolder([file("a", "root/a")], "files"), null);
  assert.equal(describeFolder([], "folder"), null);
});

test("shares upload policy with clipboard while negotiating origins independently", () => {
  assert.equal(folderBlock(access), null);
  assert.equal(folderBlock({ ...access, negotiated: { independent: false, clipboard: true } }), "unsupported");
  assert.equal(folderBlock({ ...access, negotiated: { independent: true, clipboard: false } }), null);
  for (const filePolicy of ["deny", "downloadOnly"] as const) {
    assert.equal(folderBlock({ ...access, filePolicy }), "policy");
  }
  assert.equal(folderBlock({ ...access, direction: "download" }), "direction");
  assert.equal(folderBlock({ ...access, directions: { upload: false, download: true } }), "direction");
  assert.equal(folderBlock({ ...access, sessionEpoch: null }), "disconnected");
  assert.equal(folderBlock({ ...access, platform: "desktop" }), "unsupported");
  assert.equal(sameFolderContext(access, { ...access, sessionEpoch: "replacement" }), false);
});

test("relay accepts the exact last byte and rejects the next byte across the batch", () => {
  const exact = describeFolder([file("a", "", RELAY_FILE_LIMIT - 1), file("b")], "files");
  const overflow = describeFolder([file("a", "", RELAY_FILE_LIMIT - 1), file("b", "", 2)], "files");
  assert.ok(exact && overflow);
  assert.equal(folderBlock(access, exact), null);
  assert.equal(folderBlock(access, overflow), "relayLimit");
  assert.equal(folderBlock({ ...access, route: "direct" }, overflow), null);
});
