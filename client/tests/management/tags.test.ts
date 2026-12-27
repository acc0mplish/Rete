import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { formatDeviceTags, parseTagInput, tagChange } from "../../src/components/management/tags.ts";

test("태그 입력은 NFC 정규화하고 대소문자와 순서를 유지한다", () => {
  assert.deepEqual(parseTagInput("  설비 , e\u0301 , Edge , edge "), ["설비", "é", "Edge", "edge"]);
  assert.deepEqual(parseTagInput("😀".repeat(32)), ["😀".repeat(32)]);
  assert.deepEqual(parseTagInput("1,2,3,4,5,6,7,8,9,10"), ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]);
});

test("빈 항목, 중복, 잘못된 문자와 한도 초과를 거부한다", () => {
  for (const input of [
    ",설비", "설비,", "설비,,현장", "설비, ,현장", "설비, 설비", "é,e\u0301",
    "설비\t", "\u0000", "\uD800", "\uDC00", "😀".repeat(33), "1,2,3,4,5,6,7,8,9,10,11",
  ]) {
    assert.equal(parseTagInput(input), null, JSON.stringify(input));
  }
});

test("태그 생략, 명시적 해제, 순서 변경과 동일한 값을 구분한다", () => {
  assert.equal(tagChange(undefined), undefined);
  assert.deepEqual(tagChange(" \u3000\t "), []);
  assert.deepEqual(tagChange("", ["설비"]), []);
  assert.equal(tagChange("", []), undefined);
  assert.equal(tagChange(" e\u0301 , 설비 ", ["é", "설비"]), undefined);
  assert.deepEqual(tagChange("설비, é", ["é", "설비"]), ["설비", "é"]);
});

test("이전 응답과 빈 태그는 미지정으로 표시하고 태그는 텍스트로 렌더링한다", () => {
  assert.equal(formatDeviceTags(), "미지정");
  assert.equal(formatDeviceTags([]), "미지정");
  const html = renderToStaticMarkup(createElement("span", {}, formatDeviceTags(["<b>설비</b>", "현장"])));
  assert.equal(html, "<span>&lt;b&gt;설비&lt;/b&gt;, 현장</span>");
});
