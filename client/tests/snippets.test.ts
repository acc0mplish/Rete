import assert from "node:assert/strict";
import { test } from "node:test";
import { searchSnippets, snippetInputError } from "../src/lib/snippets.ts";
import { changeSnippets, readSnippets, SNIPPETS_KEY } from "../src/lib/snippet-storage.ts";

function memoryStorage() {
  const data = new Map<string, string>();
  let accesses = 0;
  return {
    data,
    get accesses() { return accesses; },
    getItem(key: string) {
      accesses++;
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      accesses++;
      data.set(key, value);
    },
    removeItem(key: string) {
      accesses++;
      data.delete(key);
    },
  };
}

const suspicious = [
  "notes\n-----BEGIN OPENSSH PRIVATE KEY-----",
  'export APP_API_KEY="fixture-placeholder"',
  '{"password": "fixture-placeholder"}',
  "Authorization: Bearer placeholder-123",
  "https://demo:placeholder@example.invalid",
  "비밀번호: 예시",
  "eyJfixture.eyJpayload.fixture",
  "ghp_" + "a".repeat(30),
  "A1b2".repeat(8),
];

test("rejects likely secrets before any storage access and returns only an error code", () => {
  const storage = memoryStorage();
  for (const text of suspicious) {
    assert.equal(snippetInputError(text), "secret");
    assert.deepEqual(changeSnippets(storage, { text }), { error: "secret" });
  }
  assert.equal(storage.accesses, 0);
  assert.equal(storage.data.size, 0);
});

test("blocks control and pairing codes on add, edit and load", () => {
  const storage = memoryStorage();
  const plain = { id: "a".repeat(32), text: "Keep this note." };
  const codes = [
    "123456", "012345", "  012 345  ", "123-456", "0 1 2 3 4 5",
    "０１２　３４５", "Note\n012 345\nEnd",
    "상대 기기의 제어 코드: 123456", "페어링 코드 012 345 확인",
    "Control code = 123-456", "Pairing Code: 012345",
    '{"pairing_code":"012 345"}',
    "123456001234", "012345678901", "123 456 001 234", "123-456-001-234",
    "123 456\n001 234", "123.456 / 001.234", "123\t456|001\t234",
    "Note\n１２３　４５６－００１　２３４\nEnd", "１２３４５６００１２３４",
    "Control code: 123456001234", "Pairing Code = 123.456/001.234",
    "Control: 123456 / Pairing: 001234", "제어 123.456 페어링 001.234",
    "제어 코드：１２３４５６００１２３４ 확인", "페어링 코드 012345678901",
    '{"control_code":"123456001234"}',
  ];
  storage.data.set(SNIPPETS_KEY, JSON.stringify([
    plain,
    ...codes.map((text, index) => ({ id: index.toString(16).padStart(32, "0"), text })),
  ]));
  for (const text of codes) {
    assert.deepEqual(changeSnippets(storage, { text }), { error: "secret" });
    assert.deepEqual(changeSnippets(storage, { previous: plain, text }), { error: "secret" });
  }
  assert.equal(storage.accesses, 0);
  assert.deepEqual(readSnippets(storage), { entries: [plain] });
  const edited = { ...plain, text: "Updated note." };
  assert.deepEqual(changeSnippets(storage, { previous: plain, text: edited.text }), { entries: [edited] });
  assert.equal(storage.data.get(SNIPPETS_KEY), JSON.stringify([edited]));
});

test("preserves code instructions and unrelated numbers verbatim", () => {
  const storage = memoryStorage();
  const text = "  제어 코드 변경 · 페어링 코드 표시\nCheck pairing code policy.\nOrder 012345\n12345\n1234567  ";
  assert.equal(snippetInputError("Order 123456001234"), null);
  assert.equal(snippetInputError("Invoice 123456 due 001234"), null);
  const saved = changeSnippets(storage, { text });
  assert.ok("entries" in saved);
  assert.equal(saved.entries[0].text, text);
  assert.deepEqual(readSnippets(storage), saved);
});

test("accepts multiline plain text and rejects blank, oversized and control input", () => {
  assert.equal(snippetInputError("점검 메모\n  Check the API key policy.\n"), null);
  assert.equal(snippetInputError(" \n\t "), "empty");
  assert.equal(snippetInputError("a".repeat(4097)), "invalidText");
  assert.equal(snippetInputError("before\u0000after"), "invalidText");
});

test("saves, searches, edits and deletes locally while preserving whitespace", () => {
  const storage = memoryStorage();
  const text = "  Café 점검\nCheck relay routes.\n";
  const added = changeSnippets(storage, { text });
  assert.ok("entries" in added);
  const original = added.entries[0];
  assert.equal(original.text, text);
  assert.deepEqual(readSnippets(storage), added);
  assert.deepEqual(searchSnippets(added.entries, " CAFE\u0301 "), [original]);
  assert.deepEqual(searchSnippets(added.entries, "점검"), [original]);
  assert.deepEqual(searchSnippets(added.entries, "missing"), []);

  const accesses = storage.accesses;
  assert.deepEqual(changeSnippets(storage, { previous: original, text: suspicious[0] }), { error: "secret" });
  assert.equal(storage.accesses, accesses);
  assert.deepEqual(readSnippets(storage), added);

  const edited = changeSnippets(storage, { previous: original, text: "Checked." });
  assert.deepEqual(edited, { entries: [{ id: original.id, text: "Checked." }] });
  assert.deepEqual(changeSnippets(storage, { remove: original }), { error: "changed" });
  assert.ok("entries" in edited);
  assert.deepEqual(changeSnippets(storage, { remove: edited.entries[0] }), { entries: [] });
  assert.equal(storage.data.has(SNIPPETS_KEY), false);
});

test("stored records are revalidated before display and excluded from subsequent writes", () => {
  const storage = memoryStorage();
  const plain = { id: "a".repeat(32), text: "Valid note." };
  storage.data.set(SNIPPETS_KEY, JSON.stringify([
    plain,
    { id: "b".repeat(32), text: suspicious[1] },
    { id: "c".repeat(32), text: 123 },
    { ...plain, text: "Duplicate." },
  ]));
  assert.deepEqual(readSnippets(storage), { entries: [plain] });
  const result = changeSnippets(storage, { text: "Another note." });
  assert.ok("entries" in result);
  assert.equal(result.entries.length, 2);
  assert.equal(storage.data.get(SNIPPETS_KEY)?.includes(suspicious[1]), false);
});

test("reports corrupt storage and failed writes without returning data or claiming a save", () => {
  const storage = memoryStorage();
  storage.data.set(SNIPPETS_KEY, "{bad payload");
  assert.deepEqual(readSnippets(storage), { error: "storage" });
  assert.deepEqual(changeSnippets(storage, { text: "A note." }), { error: "storage" });
  assert.equal(storage.data.get(SNIPPETS_KEY), "{bad payload");

  storage.data.clear();
  const unavailable = {
    ...storage,
    setItem() { throw new Error("Fixture write failed."); },
  };
  assert.deepEqual(changeSnippets(unavailable, { text: "A note." }), { error: "storage" });
  assert.deepEqual(readSnippets(storage), { entries: [] });
});
