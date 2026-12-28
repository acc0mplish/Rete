import test from "node:test";
import assert from "node:assert/strict";

import { policyChangeLabel } from "./policy-change-label.mjs";

const MODULES = ["terminal", "clipboard.text-image"];
const CHANGES = ["lower", "changed", "incomparable"];

test("policyChangeLabel returns module:change for every valid pair", () => {
  for (const module of MODULES) {
    for (const change of CHANGES) {
      assert.equal(policyChangeLabel(module, change), `${module}:${change}`);
    }
  }
});

test("policyChangeLabel returns null for invalid modules", () => {
  const invalidModules = [
    "",
    " ",
    "Terminal",
    "TERMINAL",
    "terminal ",
    " terminal",
    "terminal.",
    "terminal:",
    "clipboard",
    "clipboard.text",
    "clipboard.text-image ",
    "clipboard.text-image\n",
    "Clipboard.text-image",
    "external",
    "toString",
    "__proto__",
    null,
    undefined,
    0,
    1,
    true,
    false,
    {},
    [],
    ["terminal"],
    Symbol("terminal"),
    1n,
  ];

  for (const module of invalidModules) {
    for (const change of CHANGES) {
      assert.equal(policyChangeLabel(module, change), null);
    }
  }
});

test("policyChangeLabel returns null for invalid changes", () => {
  const invalidChanges = [
    "",
    " ",
    "Lower",
    "LOWER",
    "lower ",
    " lower",
    "lowered",
    "changed ",
    "Changed",
    "CHANGED",
    "uncomparable",
    "incomparable ",
    "Incomparable",
    "incomparable\n",
    "unchanged",
    "toString",
    "__proto__",
    null,
    undefined,
    0,
    1,
    true,
    false,
    {},
    [],
    ["lower"],
    Symbol("lower"),
    1n,
  ];

  for (const module of MODULES) {
    for (const change of invalidChanges) {
      assert.equal(policyChangeLabel(module, change), null);
    }
  }
});

test("policyChangeLabel returns null when both arguments are invalid", () => {
  assert.equal(policyChangeLabel("invalid", "invalid"), null);
  assert.equal(policyChangeLabel(null, undefined), null);
  assert.equal(policyChangeLabel({}, []), null);
});

test("policyChangeLabel rejects missing or non-string arguments", () => {
  assert.equal(policyChangeLabel(), null);
  assert.equal(policyChangeLabel("terminal"), null);
  assert.equal(policyChangeLabel(undefined, "lower"), null);
  assert.equal(policyChangeLabel("terminal", undefined), null);
  assert.equal(policyChangeLabel(123, "lower"), null);
  assert.equal(policyChangeLabel("terminal", 456), null);
  assert.equal(policyChangeLabel({ module: "terminal" }, "lower"), null);
  assert.equal(policyChangeLabel("terminal", { change: "lower" }), null);
});
