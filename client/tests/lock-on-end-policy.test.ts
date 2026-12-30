import assert from "node:assert/strict";
import { test } from "node:test";
import { lockOnEndPolicy } from "../src/lib/lockOnEndPolicy.ts";

const languages = ["en", "ko"] as const;

for (const lang of languages) {
  test(`omitted policy leaves either actual value editable (${lang})`, () => {
    for (const checked of [false, true]) {
      const view = lockOnEndPolicy(undefined, checked, lang);
      assert.equal(view.locked, false);
      assert.equal(view.mismatch, false);
    }
  });

  test(`fixed policy compares the actual and required values (${lang})`, () => {
    const reason = "Synthetic organization rule";
    for (const on of [false, true]) {
      for (const checked of [false, true]) {
        const view = lockOnEndPolicy({ kind: "fixed", on, reason }, checked, lang);
        assert.equal(view.locked, true);
        assert.equal(view.mismatch, on !== checked);
        assert.ok(view.description.includes(reason));
      }
    }
  });

  test(`only explicit boolean fixed values with string reasons are recognized (${lang})`, () => {
    const unavailable = lockOnEndPolicy({ kind: "unavailable" }, false, lang);
    const conflict = lockOnEndPolicy({ kind: "conflict" }, false, lang);
    for (const view of [unavailable, conflict]) {
      assert.equal(view.locked, true);
      assert.equal(view.mismatch, false);
      assert.match(view.description, lang === "ko" ? /[가-힣]/ : /[A-Za-z]/);
    }
    assert.notEqual(conflict.description, unavailable.description);
    const noCoercion = { toString() { assert.fail("Coerced malformed policy data"); } };
    const malformed = [
      null, [], {}, false, 0, "fixed", { kind: "unmanaged" }, { kind: noCoercion },
      { kind: "fixed", reason: "Synthetic rule" },
      { kind: "fixed", on: false },
      ...["false", "true", 0, 1, null, noCoercion].map((on) => ({
        kind: "fixed", on, reason: "Synthetic rule",
      })),
      ...[null, false, 123, ["Synthetic rule"], noCoercion].map((reason) => ({
        kind: "fixed", on: true, reason,
      })),
    ];
    for (const rule of malformed) {
      assert.deepEqual(lockOnEndPolicy(rule, false, lang), unavailable);
    }
  });

  test(`invalid reason text never reaches the description (${lang})`, () => {
    const unavailable = lockOnEndPolicy({ kind: "unavailable" }, false, lang);
    const forbidden = [
      ...Array.from({ length: 32 }, (_, n) => n),
      ...Array.from({ length: 33 }, (_, n) => 0x7f + n),
      0x061c, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e,
      0x2066, 0x2067, 0x2068, 0x2069,
    ];
    const reasons = ["", " \u00a0\u3000 ", "x".repeat(161), "🔒".repeat(161)];
    for (const code of forbidden) reasons.push(`Synthetic${String.fromCodePoint(code)}reason`);
    for (const reason of reasons) {
      assert.deepEqual(lockOnEndPolicy({ kind: "fixed", on: true, reason }, false, lang), unavailable);
    }
    const reason = "🔒".repeat(160);
    const valid = lockOnEndPolicy({ kind: "fixed", on: true, reason }, false, lang);
    assert.equal(valid.mismatch, true);
    assert.ok(valid.description.includes(reason));
  });
}
