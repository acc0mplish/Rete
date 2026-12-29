// 이슈별 쓰기 범위(issues.json)를 해석한다. 두 이슈를 동시에 해도 되는지와, 변경이 범위 안인지를 판정한다.
import { DOC_ID, ISSUE_DOC, LIST } from "./issues.mjs";

const GITHUB_STATES = "githubStates";
export const GITHUB_STATES_SCOPE = `${LIST}#${GITHUB_STATES}`;

const split = (entry) => {
  const [path, section] = entry.split("#");
  return { path, section };
};
/** "/" 하나는 저장소 전체, '/'로 끝나면 폴더다. */
export const covers = (scope, path) => scope === "/" || scope === path || (scope.endsWith("/") && path.startsWith(scope));

/** 이슈마다 따로 적지 않아도 쓸 수 있는 곳: 자기 이슈의 절, 목록의 자기 항목, 결과 문서. */
const own = ({ id, doc }) => [...(doc ? [`${doc}#${id}`] : []), `${LIST}#${id}`, `docs/prd/${id}-result.md`];
export const whole = (lane) => [...lane.scope, ...own(lane)];

/** 두 범위가 겹치는 항목. 같은 문서라도 절이 다르면 겹치지 않는다. */
export function overlap(a, b) {
  const out = [];
  const name = (e) => e.path + (e.section ? `#${e.section}` : "");
  for (const x of a.map(split)) {
    for (const y of b.map(split)) {
      if (x.section && y.section && x.path === y.path && x.section !== y.section) continue;
      if (covers(x.path, y.path) || covers(y.path, x.path)) out.push(name(x.path.length >= y.path.length ? x : y));
    }
  }
  return [...new Set(out)];
}

/** 문서를 절로 나눈다. "## 7. …"은 "7", "## 부록 H. …"는 "부록 H", 이슈 문서는 이슈 ID, issues.json은 항목마다 나눈다. */
export function sections(path, text) {
  const out = new Map();
  if (path === LIST) {
    const { issues, githubStates, ...rest } = JSON.parse(text || "{}");
    const addIssueSection = (key, value) => {
      if (key === GITHUB_STATES || out.has(key)) throw new Error(`${path}#${key}: JSON 절 이름 충돌`);
      out.set(key, JSON.stringify(value));
    };
    out.set("머리말", JSON.stringify(rest));
    if (githubStates !== undefined) out.set(GITHUB_STATES, JSON.stringify(githubStates));
    for (const [id, { parts = {}, ...entry }] of Object.entries(issues ?? {})) {
      addIssueSection(id, entry);
      for (const [letter, part] of Object.entries(parts)) addIssueSection(id + letter, part);
    }
    return out;
  }
  const depth = ISSUE_DOC.test(path) ? /^(?=###? )/m : /^(?=## )/m;
  for (const part of text.split(depth)) {
    const head = part.match(/^###? (.*)/)?.[1];
    const key = head === undefined ? "머리말" : (head.match(/^(\d+)(?=장|\.)/)?.[1] ?? head.match(new RegExp(`^(부록 [A-Z]\\b|${DOC_ID.source})`))?.[1] ?? head.replace(/\s*\(.*$/, ""));
    out.set(key, (out.get(key) ?? "") + part);
  }
  return out;
}

/** 파일 단위로만 본 범위. 절까지는 보지 않는다(편집 훅이 쓴다). */
export function mayTouch(lane, shared, path) {
  return Object.hasOwn(shared, path) || whole(lane).some((e) => covers(split(e).path, path));
}

/** 범위를 벗어난 변경 목록. before·now는 경로를 받아 내용을 돌려준다. */
export function violations(lane, shared, files, before, now) {
  const out = [];
  for (const path of files) {
    if (Object.hasOwn(shared, path)) continue;
    const mine = whole(lane).map(split).filter((e) => covers(e.path, path));
    if (mine.some((e) => !e.section)) continue;
    if (!mine.length) {
      out.push(path);
      continue;
    }
    const allowed = new Set(mine.map((e) => e.section));
    const [a, b] = [sections(path, before(path)), sections(path, now(path))];
    for (const key of new Set([...a.keys(), ...b.keys()])) if (!allowed.has(key) && a.get(key) !== b.get(key)) out.push(`${path}#${key}`);
  }
  return out;
}

/** 여러 작업이 함께 고쳐도 되는 파일: 생성물과 shared에 적은 파일. */
export const together = (list) => ({ ...Object.fromEntries((list.generated ?? []).flatMap((g) => g.files.map((f) => [f, `생성물. ${g.run}가 다시 만든다`]))), ...list.shared });

/** 목록에 적은 경로가 쓸 수 있는 모양이고, 가리키는 절이 실재하는지 본다. */
export function problems(issues, read) {
  const out = [];
  for (const it of issues.values()) {
    if (it.listed && !it.done && !it.scope.length) out.push(`${it.id}: 쓰기 범위가 없음`);
    if (it.done) continue;
    for (const { path, section } of it.scope.map(split)) {
      if (path !== "/" && /(^|\/)\.\.(\/|$)|^\/|[*\\]/.test(path)) out.push(`${it.id}: 쓸 수 없는 경로 ${path}`);
      if (section && !sections(path, read(path)).has(section)) out.push(`${it.id}: ${path}에 '${section}' 절이 없음`);
    }
  }
  return out;
}
