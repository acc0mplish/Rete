import assert from "node:assert/strict";
import { test } from "node:test";
import { RemoteInput } from "../src/lib/input.ts";
import { TEXT_SEND_LIMIT, textSendConnection, textSendPolicy, validTypedText } from "../src/lib/text-send.ts";

test("text send requires both build opt-ins and rejects a managed build", () => {
  assert.equal(textSendPolicy("1", "allow", false), true);
  for (const flag of [undefined, "0", true]) assert.equal(textSendPolicy(flag, "allow", false), false);
  for (const policy of [undefined, "deny", "ALLOW", true]) assert.equal(textSendPolicy("1", policy, false), false);
  assert.equal(textSendPolicy("1", "allow", true), false);
});

test("availability requires every gate and a connected generation", () => {
  const access = { allowed: true, active: true, interactive: true, unlocked: true, focused: true, connection: 4 };
  assert.equal(textSendConnection(access), 4);
  for (const key of ["allowed", "active", "interactive", "unlocked", "focused"] as const) {
    assert.equal(textSendConnection({ ...access, [key]: false }), null);
  }
  assert.equal(textSendConnection({ ...access, connection: null }), null);
  assert.equal(textSendConnection({ ...access, connection: 5 }), 5);
});

test("typed text preserves Unicode chunks and user line breaks without appending Enter", () => {
  const text = "가".repeat(511) + "🙂\n봄";
  const actual: unknown[] = [];
  RemoteInput.prototype.sendText.call({
    enqueue(events: unknown[], urgent: boolean) {
      assert.equal(urgent, true);
      actual.push(...events);
    },
  }, text);
  assert.deepEqual(actual, [
    { type: "text", text: "가".repeat(511) + "🙂" },
    { type: "text", text: "\r봄" },
  ]);
  assert.equal(validTypedText(""), false);
  assert.equal(validTypedText(" "), true);
  assert.equal(validTypedText("🙂".repeat(TEXT_SEND_LIMIT / 2)), true);
  assert.equal(validTypedText("가".repeat(TEXT_SEND_LIMIT + 1)), false);
});

test("typed text rejects incomplete UTF-16 and counts both units of a pair", () => {
  const boundary = "봄".repeat(16_382) + "🙂";
  assert.equal(validTypedText(boundary), true);
  assert.equal(validTypedText(boundary + "가"), false);
  for (const text of [boundary.slice(0, -1), "\uDC00", "가\uD800봄", "🙂\uDC00🙂"]) {
    assert.equal(validTypedText(text), false);
  }
});
