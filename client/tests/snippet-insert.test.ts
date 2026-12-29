import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { insertSnippet } from "../src/lib/snippet-insert.ts";

test("picker keys the pressed button by content within each snippet id", () => {
  const source = readFileSync(new URL("../src/components/SnippetPicker.tsx", import.meta.url), "utf8");
  assert.match(source, /<li key=\{entry\.id\}>[^<]*<button[^>]*key=\{entry\.text\}/);
});

test("inserts at the beginning, middle, and end of the draft", () => {
  assert.deepEqual(insertSnippet("", 0, 0, "pwd"), { value: "pwd", caret: 3 });
  assert.deepEqual(insertSnippet("ab", 0, 0, "ls "), { value: "ls ab", caret: 3 });
  assert.deepEqual(insertSnippet("ab", 1, 1, "ls "), { value: "als b", caret: 4 });
  assert.deepEqual(insertSnippet("ab", 2, 2, "ls "), { value: "abls ", caret: 5 });
});

test("replaces Korean selection using textarea offsets and LF line endings", () => {
  assert.deepEqual(insertSnippet("😀변경 끝", 2, 4, "안녕\r\n다음"), {
    value: "😀안녕\n다음 끝", caret: 7,
  });
});

test("rejects invalid ranges and unsafe snippet values", () => {
  for (const [start, end] of [[-1, 1], [2, 1], [0, 3], [0.5, 1], [0, NaN]]) {
    assert.equal(insertSnippet("ab", start, end, "ls"), null);
  }
  for (const text of ["", "012345", "비밀번호: 예시", "echo\x1b", "a".repeat(4097)]) {
    assert.equal(insertSnippet("ab", 0, 2, text), null);
  }
});
