import assert from "node:assert/strict";
import { test } from "node:test";
import { alternateExit, makeCorpus } from "../scripts/vt-spike/corpus.mjs";
import { measureRound } from "../scripts/vt-spike/xterm.mjs";

test("VT corpus is deterministic UTF-8 with one alternate screen round trip", () => {
  const corpus = makeCorpus();
  assert.deepEqual(corpus, makeCorpus());
  assert.equal(corpus.length, 10816);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(corpus);
  assert.equal(text.split("한글 log").length - 1, 512);
  assert.equal(text.split("\x1b[?1049h").length - 1, 1);
  assert.equal(text.split(alternateExit).length - 1, 1);
  assert.ok(text.endsWith(alternateExit));
});

test("installed xterm parses both screens, restores scrollback, and resizes", () => {
  assert.ok(Number.isFinite(measureRound(makeCorpus())));
});

test("xterm measurement rejects a truncated alternate screen exit", () => {
  assert.throws(() => measureRound(makeCorpus().subarray(0, -1)), /Invalid VT corpus suffix/);
});
