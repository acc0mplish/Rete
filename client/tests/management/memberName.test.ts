import assert from "node:assert/strict";
import test from "node:test";
import { validMemberName, matchesMemberName } from "../../src/components/management/memberName.ts";

test("validMemberName requires a trimmed, nonempty string", () => {
  for (const value of [undefined, null, 123, true, ["김"], {}, "", " ", " 김", "김 ", "\u00a0김"]) {
    assert.equal(validMemberName(value), false);
  }

  assert.equal(validMemberName("김"), true);
  assert.equal(validMemberName("김 민수 (QA)."), true);
});

test("validMemberName caps length at 80 UTF-16 code units", () => {
  assert.equal(validMemberName("가".repeat(80)), true);
  assert.equal(validMemberName("가".repeat(81)), false);
  assert.equal(validMemberName("😀".repeat(40)), true);
  assert.equal(validMemberName("😀".repeat(40) + "가"), false);
});

test("validMemberName rejects embedded controls, lone surrogates, and replacement characters", () => {
  for (const character of ["\u0000", "\n", "\u007f", "\u0085", "\ud800", "\udc00", "\ufffd"]) {
    assert.equal(validMemberName(`김${character}수`), false, JSON.stringify(character));
  }
});

test("matchesMemberName finds Korean substrings in either normalization form", () => {
  const label = "담당 김민수 (QA)";
  const name = "김민수";

  assert.equal(matchesMemberName(label.normalize("NFD"), name), true);
  assert.equal(matchesMemberName(label, name.normalize("NFD")), true);
  assert.equal(matchesMemberName(label, "김민서"), false);
});

test("matchesMemberName ignores case and treats punctuation literally", () => {
  assert.equal(matchesMemberName("Member [QA] A.B", "[qa] a.b"), true);
  assert.equal(matchesMemberName("Member [qa] a.b", "[QA] A.B"), true);
  assert.equal(matchesMemberName("Member [QA] A-B", "a.b"), false);
  assert.equal(matchesMemberName("Member QA A.B", "[qa]"), false);
});
