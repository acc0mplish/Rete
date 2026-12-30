// Fixed CDP and DOM operations. Each step declares the complete outgoing batch.
const compose = (text) => ["compose", text, []];
const commit = (text) => ["commit", text, [text]];
const dom = (operations, texts = []) => ["dispatch", operations, texts];
const interactive = (value) => ["interactive", value, []];

export const cases = [
  ["cdp-composition", [compose("ㅎ"), compose("하"), compose("한"), commit("한")]],
  ["candidate", [compose("하"), compose("한"), commit("글")]],
  ["duplicate-consecutive", [
    dom([["start"], ["end", "솔"], ["end", "솔"], ["input", "솔"]], ["솔"]),
    dom([["input", "가"], ["input", "가"]], ["가", "가"]),
  ]],
  ["switch", [
    dom([["start"]]),
    interactive(false),
    dom([["end", "잠"], ["input", "잠"]]),
    interactive(true),
    ["language", null, []],
    commit("A"),
    ["language", null, []],
    compose("밤"), commit("밤"),
  ]],
  ["cancellation", [compose("취"), compose("")]],
  ["syllable-final", [
    compose("ㄱ"), compose("가"), compose("각"), commit("각"),
    compose("ㄷ"), compose("다"), compose("달"), compose("닭"), commit("닭"),
  ]],
];
