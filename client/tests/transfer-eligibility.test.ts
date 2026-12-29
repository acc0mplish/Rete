import assert from "node:assert/strict";
import { test } from "node:test";
import {
  RELAY_FILE_LIMIT, SYNTHETIC_FILE_LIMIT, transferBlock, validTransferFile,
  type TransferAccess, type TransferFile,
} from "../src/lib/transfer-eligibility.ts";

const direct: TransferAccess = {
  filePolicy: "allow", negotiated: { independent: true, clipboard: true }, direction: "download", route: "direct",
};
const file = (size: number, origin: TransferFile["origin"] = "independent"): TransferFile =>
  ({ path: ["sample.bin"], origin, size });

test("relay cap is inclusive and covers the entire selection across both file origins", () => {
  const relay = { ...direct, route: "relay" as const };
  const batch = [file(RELAY_FILE_LIMIT - 1), file(1, "clipboard")];
  assert.equal(transferBlock(batch, relay), null);
  assert.equal(transferBlock([...batch, file(1)], relay), "relayLimit");
  assert.equal(transferBlock([file(RELAY_FILE_LIMIT + 1, "clipboard")], direct), null);
  assert.equal(transferBlock([file(SYNTHETIC_FILE_LIMIT + 1)], direct), "invalid");
});

test("file policy applies equally to independent and clipboard files, with separate negotiation", () => {
  for (const origin of ["independent", "clipboard"] as const) {
    const selected = [file(1, origin)];
    const readOnly = { ...direct, filePolicy: "downloadOnly" as const };
    assert.equal(transferBlock(selected, readOnly), null);
    assert.equal(transferBlock(selected, { ...readOnly, direction: "upload" }), "policy");
    assert.equal(transferBlock(selected, { ...direct, filePolicy: "deny" }), "policy");
    assert.equal(transferBlock(selected, { ...direct, negotiated: { ...direct.negotiated, [origin]: false } }),
      "unsupported");
  }
});

test("only bounded safe display segments and integral byte counts are accepted", () => {
  for (const path of [[], [".."], ["nested", ""], ["a/b"], ["a\\b"], ["a\0b"], ["é".repeat(513)],
    Array<string>(65).fill("folder")]) {
    assert.equal(validTransferFile({ ...file(1), path }), false);
  }
  for (const size of [NaN, Infinity, -1, 0.5]) assert.equal(validTransferFile(file(size)), false);
  assert.equal(validTransferFile({ ...file(0), path: ["folder", "샘플.txt"] }), true);
});
