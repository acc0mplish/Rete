// 시험용 이슈. 실제 이슈는 계속 바뀌고 끝나므로, 고정된 커밋에 가짜 단계 M9의 이슈 문서와 매핑 표를 얹어 시험한다.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LIST, parse } from "./issues.mjs";

/** 시험이 올라타는 커밋. main에 있어야 한다. */
export const SNAPSHOT = "47bddbed68c020f86b497afdb6dcdfd2da59a527";
export const DOC = "docs/prd/M9-issues.md";
export const MAP = "docs/prd/M9-issue-map.md";

const prd = (doc, ...parts) => parts.map((p) => `docs/prd/${doc}.md#${p}`);
// ID: [의존 행, 선행, 범위]
const M9 = {
  "M9-E01": ["없음", {}, prd("PRD-1-module-foundation", "7", "부록 H")],
  "M9-E02": ["없음", {}, [...prd("PRD-1-module-foundation", "3", "4"), "docs/prd/M4-entitlement-design.md"]],
  "M9-E03": ["없음", {}, prd("PRD-1-module-foundation", "7")],
  "M9-E04": ["없음", {}, prd("PRD-2-protocol", "8", "부록 G")],
  "M9-E05": ["M9-E04", { hard: { 문서: ["M9-E04"] } }, prd("PRD-3-policy-entitlement", "11")],
  "M9-E08": ["없음", {}, prd("PRD-3-policy-entitlement", "9")],
  "M9-01": ["M0-17, M1 #34(완료). M9-E01과 독립", {}, ["Cargo.toml", "crates/airhand-module/", "crates/airhand-link/src/lib.rs", "crates/airhand-link/src/module/", `${LIST}#M9-24`]],
  "M9-02": ["M9-01, M9-E03(값)", { hard: { 문서: ["M9-01"] }, partial: { 문서: ["M9-E03"] } }, ["scripts/fixture/M9-02/"]],
  "M9-24": ["M9-01–M9-02", { hard: { 문서: ["M9-01", "M9-02"] } }, ["scripts/fixture/M9-24/"]],
  "M9-26": ["없음", {}, ["scripts/strings/"]],
  "M9-30": ["없음", { blocked: { 문서: ["이름을 정해야 함"] } }, ["scripts/fixture/M9-30/"]],
};

/** 가짜 이슈를 쓴다. 실제 문서의 열린 이슈는 겹치지 않는 범위로 채운다. */
export function writeIssues(root) {
  const block = ([id, [needs]]) => `### ${id}. ${id} 제목\n\n- 상태: ${id === "M9-30" ? "미착수. **차단: 사용자 결정 대기**" : "미착수"}\n- 작업: 시험\n- 수용 기준:\n  - [ ] 첫째\n  - [ ] 둘째\n- 의존: ${needs}. 크기: M.\n`;
  writeFileSync(join(root, DOC), `# M9 시험용\n\n${Object.entries(M9).map(block).join("\n")}`);
  const rows = Object.keys(M9).map((id, i) => `| ${id} | ${id} 제목 | 미착수 | [#${900 + i}](x) |`);
  writeFileSync(join(root, MAP), `# M9 매핑\n\n| ID | 제목 | 상태 | GitHub |\n|---|---|---|---|\n${rows.join("\n")}\n`);
  // SNAPSHOT은 개명 전 커밋이다. 실사용 목록의 생성기와 공유 경로만 당시 이름으로 되돌린다.
  const list = JSON.parse(readFileSync(new URL("./issues.json", import.meta.url), "utf8")
    .replaceAll("crates/rete-", "crates/airhand-").replaceAll("/app/rete/android/", "/app/airhand/android/"));
  const issues = Object.fromEntries(Object.entries(M9).map(([id, [, needs, scope]]) => [id, { ...needs, scope: { 추정: scope }, ...(id === "M9-01" && { note: "시험용 참고" }) }]));
  issues["GH-33"] = { size: "M", scope: { 추정: ["scripts/fixture/GH-33/"] } };
  issues["M9-26"].parts = {
    a: { title: "첫 조각", size: "S", scope: { 추정: ["scripts/strings/a/"] } },
    b: { title: "둘째 조각", size: "S", scope: { 추정: ["scripts/strings/b/"] } },
    c: { title: "셋째 조각", size: "S", after: ["a"], scope: { 추정: ["scripts/strings/c/"] } },
  };
  writeFileSync(join(root, LIST), `${JSON.stringify({ generated: list.generated, shared: list.shared, outside: {}, issues }, null, 2)}\n`);
  const outside = Object.fromEntries([...parse(root).issues.values()].filter((i) => !i.done && !i.listed && !i.of).map((i) => [i.id, "시험에서 쓰지 않음"]));
  writeFileSync(join(root, LIST), `${JSON.stringify({ generated: list.generated, shared: list.shared, outside, issues }, null, 2)}\n`);
}
