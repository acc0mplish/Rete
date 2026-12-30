import assert from "node:assert/strict";
import test from "node:test";
import { cases } from "./korean-composition.mjs";
import { checkedTexts, editorModel } from "./korean-cross-os.mjs";

test("fixed operations preserve candidate, consecutive, switch and cancellation output", () => {
  const trace = { cases: cases.map(([name, steps]) => ({
    name, texts: steps.flatMap(([, , expected]) => expected),
  })) };
  assert.deepEqual(trace.cases, [
    { name: "cdp-composition", texts: ["한"] },
    { name: "candidate", texts: ["글"] },
    { name: "duplicate-consecutive", texts: ["솔", "가", "가"] },
    { name: "switch", texts: ["A", "밤"] },
    { name: "cancellation", texts: [] },
    { name: "syllable-final", texts: ["각", "닭"] },
  ]);
  assert.equal(editorModel(trace), "한글솔가가A밤각닭");
});

test("batch validation rejects missing, duplicate, reordered and non-text output", () => {
  const text = (value) => ({ type: "text", text: value });
  assert.deepEqual(checkedTexts([text("가"), text("가")], ["가", "가"]), ["가", "가"]);
  assert.deepEqual(checkedTexts([], []), []);
  for (const batch of [
    [],
    [text("가"), text("가")],
    [text("각"), text("가")],
    [{ type: "key", text: "가" }],
    [{ ...text("가"), device: "unexpected" }],
    [null],
  ]) {
    assert.throws(() => checkedTexts(batch, ["가"]), /Unexpected RemoteInput output/);
  }
  assert.throws(() => checkedTexts([text("각"), text("가")], ["가", "각"]));
});
