import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_OCR_QUERY_LENGTH, MAX_OCR_TEXT_LENGTH, normalizeOcrText, ocrMatchOffsets,
} from "../src/lib/ocr-edit.ts";

test("OCR find uses literal, case-sensitive, non-overlapping UTF-16 offsets", () => {
  assert.deepEqual(ocrMatchOffsets("🔎로컬 로컬", "로컬"), [2, 5]);
  assert.deepEqual(ocrMatchOffsets("[x] [X] [x]", "[x]"), [0, 8]);
  assert.deepEqual(ocrMatchOffsets("aaaa", "aa"), [0, 2]);
  assert.deepEqual(ocrMatchOffsets("text", ""), []);
  assert.deepEqual(ocrMatchOffsets("text", "absent"), []);
});

test("OCR search bounds both inputs and measures normalized textarea text", () => {
  const text = "a".repeat(MAX_OCR_TEXT_LENGTH);
  const query = "a".repeat(MAX_OCR_QUERY_LENGTH);
  assert.equal(ocrMatchOffsets(text, query).length, MAX_OCR_TEXT_LENGTH / MAX_OCR_QUERY_LENGTH);
  assert.deepEqual(ocrMatchOffsets(text, query + "a"), []);
  assert.deepEqual(ocrMatchOffsets(text + "a", query), []);
  const normalized = normalizeOcrText("줄\r\nline\r줄");
  assert.equal(normalized, "줄\nline\n줄");
  assert.deepEqual(ocrMatchOffsets(normalized, "줄"), [0, 7]);
});
