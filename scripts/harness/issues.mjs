#!/usr/bin/env node
// 이슈의 원문·상태는 docs/prd에서, 의존과 쓰기 범위는 scripts/harness/issues.json에서 읽어 하나로 합친다.
//
//   node scripts/harness/issues.mjs status        지금 착수할 수 있는 이슈와 막힌 이슈
//   node scripts/harness/issues.mjs show M2-05    이슈 원문, 선행 이슈 상태, 목록에 적은 의존과 범위의 출처
//
// 읽는 문서: M*-issues.md(이슈 원문), M*-issue-map.md(상태와 GitHub 번호). 새 단계의 문서도 이름이 같은 꼴이면 저절로 읽는다.
// GitHub 스냅샷이 있으면 완료 판정에 우선한다. 그 외 기존 이슈는 매핑 표, 상태 행, 수용 기준을 따른다.
// 카탈로그 전용 이슈는 CMP-01 또는 GH-33, 큰 이슈를 나눈 조각은 M2-05a.
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const LIST = "scripts/harness/issues.json";
export const ISSUE_DOC = /^docs\/prd\/M\d+-issues\.md$/;
export const MAP_DOC = /^docs\/prd\/M\d+-issue-map\.md$/;
const CMP_ID = /CMP-(?:0[1-9]|[1-3]\d|4[0-4])/;
export const CMP_DOC = /^docs\/prd\/remote-features\/(CMP-\d{2})\.md$/;
const GH_ID = /GH-[1-9]\d*/;
const DOC_ID_SOURCE = `(?:M\\d+-E?\\d{2}|E-\\d{2}|${CMP_ID.source})`;
const CATALOG_ID = new RegExp(`^(?:${CMP_ID.source}|${GH_ID.source})$`);
/** 명령에 쓸 수 있는 ID. */
export const LANE_ID = new RegExp(`^(?:${DOC_ID_SOURCE}|${GH_ID.source})[a-z]?$`);
/** 이슈 문서의 절 제목에 쓰이는 ID. */
export const DOC_ID = new RegExp(`${DOC_ID_SOURCE}\\b`);

const GUESS = "추정";
const CITED = "문서";
/** {"문서": [...], "추정": [...]}를 한 목록으로 편다. */
const flat = (x) => [...(x?.[CITED] ?? []), ...(x?.[GUESS] ?? [])];
const KINDS = ["hard", "partial", "soft"];
/** 이슈 크기의 중앙값 일수(M0-issues.md 0장 크기 표기). */
const DAYS = { S: 0.5, M: 2, L: 4 };

/** "M0-13–16", "M2-01–M2-10", "#35"가 섞인 글에서 ID를 뽑는다. byNumber는 GitHub 번호를 문서 ID로 바꾼다. */
function mentioned(text, byNumber) {
  const spread = text.replace(/\b(M\d+-E?|E-|CMP-)(\d{2})\s*[–~]\s*(?:\1)?(\d{2})\b/g, (_, kind, from, to) => {
    const out = [];
    for (let n = Number(from); n <= Number(to); n++) out.push(`${kind}${String(n).padStart(2, "0")}`);
    return out.join(" ");
  });
  const docs = [...spread.matchAll(new RegExp(`(?<!-)\\b(?:${DOC_ID_SOURCE}|${GH_ID.source})\\b`, "g"))].map((m) => m[0]);
  return [...new Set([...docs, ...[...spread.matchAll(/#(\d+)/g)].map((m) => byNumber.get(m[1]) ?? `GH-${m[1]}`)])];
}

/** 의존 행이 말하는 ID. "M2-02와 독립"처럼 의존이 아니라고 적은 문장은 뺀다. */
const cited = (line, self, byNumber) => mentioned(line.split(/\s크기:/)[0].split(". ").filter((s) => !/독립|비의존/.test(s)).join(". "), byNumber).filter((id) => id !== self);

const cells = (row) => row.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());
/** "미완료", "부분 완료", "완료 대기"는 끝난 것이 아니다. 확실하지 않으면 열린 것으로 본다. */
const finished = (status) => /^[\s*_~`]*(?:완료|닫힘)(?!.*(?:대기|예정|보류|아님|미완|남음))/.test(status);

/** 매핑 표 두 가지를 읽는다: ID·상태·GitHub 열이 있는 표와, 기존 이슈·현재 상태 열이 있는 표. */
function readMap(text, status, byNumber) {
  let head = null;
  for (const line of text.split("\n")) {
    if (!line.startsWith("|")) {
      head = null;
      continue;
    }
    const row = cells(line);
    if (!head) {
      head = row;
      continue;
    }
    if (/^:?-+/.test(row[0])) continue;
    const at = (name) => row[head.indexOf(name)] ?? "";
    if (head.includes("ID") && head.includes("상태") && head.includes("GitHub")) {
      const n = at("GitHub").match(/#(\d+)/)?.[1];
      if (n) byNumber.set(n, at("ID"));
      status.set(at("ID"), { done: finished(at("상태")), text: at("상태"), github: n, title: at("제목") });
    } else if (head.includes("기존 이슈") && head.includes("현재 상태")) {
      for (const [, n] of row[0].matchAll(/\[#(\d+)\]/g)) {
        status.set(`GH-${n}`, { done: finished(at("현재 상태")), text: at("현재 상태"), github: n, title: row[0].replace(/\[#\d+\]\([^)]*\)/g, "").trim(), body: head.map((h, i) => `- ${h}: ${row[i] ?? ""}`).join("\n") });
      }
    }
  }
}

function checkboxCounts(body) {
  const boxes = [...body.matchAll(/^\s*- \[([ xX])\]/gm)].map((m) => m[1] !== " ");
  return { met: boxes.filter(Boolean).length, total: boxes.length };
}

/** 문서와 목록을 읽어 이슈 표를 만든다. paths는 저장소의 파일 목록, read는 경로를 받아 내용을 돌려준다. */
export function collect(paths, read) {
  const get = (p) => read(p).replace(/\r\n/g, "\n");
  const list = JSON.parse(get(LIST) || "{}");
  const byNumber = new Map();
  const status = new Map();
  for (const p of paths.filter((f) => MAP_DOC.test(f)).sort()) readMap(get(p), status, byNumber);
  const issues = new Map();
  for (const doc of paths.filter((f) => ISSUE_DOC.test(f)).sort()) {
    for (const part of get(doc).split(/^(?=###? )/m)) {
      const [, id, title] = part.match(new RegExp(`^### (${DOC_ID.source})\\. (.+)`)) ?? [];
      if (!id) continue;
      const { met, total } = checkboxCounts(part);
      const line = part.match(/^- 의존:.*$/m)?.[0] ?? "";
      const mapped = status.get(id);
      const state = part.match(/^- 상태: *(.*)$/m)?.[1] ?? "";
      issues.set(id, {
        id, title: title.trim(), doc, body: part.trim(), line, state, met, total, github: mapped?.github,
        said: finished(state) || (total > 0 && met === total), mapped: mapped?.done ?? false, days: DAYS[line.match(/크기: ([SML])/)?.[1]] ?? 0,
      });
    }
  }
  // 문서에 자기 절이 없는 GitHub 이슈. 상태는 매핑 표의 "기존 이슈" 표에서 온다.
  for (const [id, s] of status) {
    if (!issues.has(id) && !issues.has(byNumber.get(s.github)) && id.startsWith("GH-")) issues.set(id, { id, title: s.title, doc: null, body: `### #${s.github}. ${s.title}\n\n${s.body}`, line: "", state: s.text, met: 0, total: 0, github: s.github, said: false, mapped: s.done, days: 0 });
  }
  const numbers = new Map(byNumber);
  for (const { github, id } of issues.values()) {
    if (github && !numbers.has(github)) numbers.set(github, id);
  }
  for (const [id, entry] of Object.entries(list.issues ?? {})) {
    if (!Object.hasOwn(entry, "github")) continue;
    if (!Number.isSafeInteger(entry.github) || entry.github <= 0 || !LANE_ID.test(id)) throw new Error(`${id}: 유효한 이슈 ID와 양의 정수 github 번호 필요`);
    const github = String(entry.github);
    const existing = issues.get(id);
    const owner = numbers.get(github);
    if ((id.startsWith("GH-") && id !== `GH-${github}`) || (existing?.github && existing.github !== github) || (owner && owner !== id && existing?.github !== github)) {
      throw new Error(`${id}: GitHub #${github} 매핑 충돌 (${owner ?? existing?.github ?? id})`);
    }
    if (!existing) {
      if (!CATALOG_ID.test(id) || typeof entry.title !== "string" || !entry.title.trim()) throw new Error(`${id}: 카탈로그 이슈 ID와 title 필요`);
      issues.set(id, {
        id, title: entry.title, doc: null, body: `### ${id}. ${entry.title}\n\nGitHub #${github}`,
        line: "", state: "", met: 0, total: 0, said: false, mapped: false, days: 0, github,
      });
    } else {
      existing.github = github;
    }
    if (!owner) numbers.set(github, id);
    if (!byNumber.has(github)) byNumber.set(github, id);
  }
  if (!issues.size) throw new Error("이슈를 찾지 못함 (문서 형식 또는 카탈로그 확인)");

  const githubStates = list.githubStates === undefined ? {} : list.githubStates;
  if (!githubStates || typeof githubStates !== "object" || Array.isArray(githubStates)) throw new Error("githubStates 객체 필요");
  for (const [number, state] of Object.entries(githubStates)) {
    if (!/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number)) || (state !== "OPEN" && state !== "CLOSED")) throw new Error(`githubStates: GitHub #${number} 번호 또는 상태 오류`);
  }

  const cmpPaths = new Map(paths.map((p) => p.match(CMP_DOC)).filter(Boolean).map(([path, id]) => [id, path]));
  const dependency = (id) => issues.has(id) || !id.startsWith("GH-") ? id : byNumber.get(id.slice(3)) ?? id;
  const closedDependencies = new Map();
  for (const it of [...issues.values()]) {
    const e = list.issues?.[it.id];
    it.githubState = githubStates[it.github];
    it.awaitingGithubState = Boolean(e?.github && !it.githubState);
    it.done = it.githubState === "CLOSED" || (!it.githubState && !it.awaitingGithubState && (it.said || it.mapped));
    it.listed = Boolean(e);
    const closedCatalog = it.listed && !it.doc && CATALOG_ID.test(it.id) && it.githubState === "CLOSED";
    it.outside = list.outside?.[it.id];
    for (const k of KINDS) it[k] = flat(e?.[k]).map(dependency);
    // CMP 원문과 체크 수는 표시용이다. 조각으로 나누기 전의 직접 의존만 대조한다.
    if (!it.doc && cmpPaths.has(it.id)) {
      it.body = get(cmpPaths.get(it.id)).trim();
      Object.assign(it, checkboxCounts(it.body));
      it.cmpLine = it.body.match(/^선행 항목 ·.*$/m)?.[0] ?? "";
      it.cmpHard = it.hard.filter((d) => /^CMP-\d{2}$/.test(d));
    }
    it.scope = flat(e?.scope);
    it.note = e?.note;
    it.blocked = [
      ...flat(e?.blocked),
      ...(it.awaitingGithubState ? [`githubStates에 GitHub #${it.github} 상태 없음`] : []),
    ].join(" / ") || undefined;
    it.days ||= DAYS[e?.size] ?? 0;
    if (e?.github && !it.days && !it.doc) it.days = DAYS.M;
    const parts = Object.entries(e?.parts ?? {});
    for (const [letter, p] of parts) {
      if (!/^[a-z]$/.test(letter)) throw new Error(`${it.id}: 유효하지 않은 조각 ID ${letter}`);
      const id = it.id + letter;
      issues.set(id, {
        id, of: it.id, title: p.title, doc: null, github: it.github, line: "", state: "", listed: true, blocked: it.blocked, note: [it.note, p.note].filter(Boolean).join(" ") || undefined,
        githubState: it.githubState, awaitingGithubState: it.awaitingGithubState,
        body: `### ${id}. ${p.title}\n\n${it.id}의 조각이다. 이 제목에 드는 작업만 하고, 나머지는 아래 원문의 다른 조각에 맡긴다. 아직 정해지지 않은 값이 필요한 부분은 남겨 결과 문서에 적는다. 그 결정은 ${it.id}을(를) 닫을 때 확인한다. 수용 기준 체크와 "- 상태:" 행은 조각이 모두 끝난 뒤 ${it.id}에서 고친다.\n끝나면 ${LIST}의 ${it.id} → parts → ${letter}에 "done": true를 적는다.\n\n${it.body}`,
        met: p.done ? 1 : 0, total: 1, done: Boolean(p.done) || it.done, days: DAYS[p.size] ?? DAYS.M,
        hard: [...it.hard, ...(p.after ?? []).map((l) => it.id + l)], partial: [], soft: [...it.partial, ...it.soft], scope: flat(p.scope),
      });
      if (closedCatalog) closedDependencies.set(id, [...new Set([...issues.get(id).hard, ...it.partial])]);
    }
    if (parts.length) {
      // 나눈 이슈 자체는 조각을 모두 합친 뒤 수용 기준을 맞춰 보고 닫는 일만 남는다.
      it.parts = parts.map(([l]) => it.id + l);
      Object.assign(it, { hard: [...new Set([...it.hard, ...it.partial, ...it.parts])], partial: [], days: DAYS.S });
    }
    if (closedCatalog) closedDependencies.set(it.id, [...new Set([...it.hard, ...it.partial])]);
  }
  // Seed only independently completed issues. Missing dependencies and cycles cannot unlock themselves.
  for (const id of closedDependencies.keys()) issues.get(id).done = false;
  let changed;
  do {
    changed = false;
    for (const [id, dependencies] of closedDependencies) {
      const it = issues.get(id);
      if (!it.done && dependencies.every((d) => issues.get(d)?.done)) {
        it.done = true;
        changed = true;
      }
    }
  } while (changed);
  for (const [id, dependencies] of closedDependencies) {
    const it = issues.get(id);
    if (!it.done) Object.assign(it, { closedPending: true, pendingDependencies: dependencies });
  }
  for (const it of issues.values()) {
    const unknown = KINDS.flatMap((k) => it[k]).filter((id) => !issues.has(id));
    if (unknown.length) it.blocked = [it.blocked, `등록되지 않은 선행 이슈: ${[...new Set(unknown)].join(", ")}`].filter(Boolean).join(" / ");
  }
  return { issues, list, status, byNumber };
}

function walk(root) {
  const paths = readdirSync(join(root, "docs/prd")).map((f) => `docs/prd/${f}`);
  const dir = "docs/prd/remote-features";
  try {
    return paths.concat(readdirSync(join(root, dir)).map((f) => `${dir}/${f}`).filter((p) => CMP_DOC.test(p)));
  } catch (e) {
    if (e.code === "ENOENT") return paths;
    throw e;
  }
}
export function parse(root) {
  return collect(walk(root), (p) => {
    try {
      return readFileSync(join(root, p), "utf8");
    } catch (e) {
      if (e.code === "ENOENT") return "";
      throw e;
    }
  });
}

/** 끝난 것으로 적혔지만 매핑 표에는 아직 반영되지 않은 이슈. */
export const unmapped = (issues) => [...issues.values()].filter((i) => i.said && !i.mapped && i.doc && i.github && !i.githubState).map((i) => i.id);
/** 열려 있지만 목록에 없어 배정할 수 없는 이슈. */
export const unlisted = (issues) => [...issues.values()].filter((i) => !i.done && !i.listed && !i.outside).map((i) => i.id);

/** 목록과 문서가 맞는지 본다. 문제를 문자열 목록으로 돌려준다. */
export function problems({ issues, list, byNumber }) {
  const out = [];
  for (const id of unlisted(issues)) out.push(`${id}: ${LIST}에 없어 배정할 수 없음. 의존과 쓰기 범위를 적거나, 배정하지 않을 이슈면 outside에 이유를 적을 것`);
  for (const [id, e] of Object.entries(list.issues ?? {})) {
    const it = issues.get(id);
    if (!it) {
      out.push(`${id}: 이슈 문서와 매핑 표에 없는 이슈`);
      continue;
    }
    for (const d of KINDS.flatMap((k) => it[k])) if (!issues.has(d)) out.push(`${id}: 없는 이슈 ${d}에 의존`);
    for (const p of Object.values(e.parts ?? {})) for (const l of p.after ?? []) if (!e.parts[l]) out.push(`${id}: 없는 조각 ${l} 뒤로 적힘`);
    if (it.cmpHard) {
      if (!it.cmpLine) out.push(`${id}: '선행 항목 ·' 행이 없음`);
      const links = new Set([...it.cmpLine.matchAll(/\]\((?:\.\/)?(CMP-\d{2})\.md\)/g)].map((m) => m[1]));
      for (const d of links) if (!it.cmpHard.includes(d)) out.push(`${id}: 선행 항목 ${d}이(가) ${LIST}의 hard에 없음`);
      for (const d of it.cmpHard) if (!links.has(d)) out.push(`${id}: ${d} 선행 항목 링크가 없음`);
    }
    if (it.done) continue;
    if (!it.days) out.push(`${id}: 크기(S·M·L)를 알 수 없음`);
    if (!it.doc) continue;
    if (!it.line) out.push(`${id}: '- 의존:' 행이 없음`);
    if (!it.total) out.push(`${id}: 수용 기준 체크박스가 없음`);
    // "문서"라고 적은 것은 정말 문서에 있어야 하고, 문서의 의존은 빠짐없이 목록에 있어야 한다.
    const row = cited(it.line, id, byNumber);
    const listed = KINDS.flatMap((k) => it[k]);
    for (const d of row) if (!listed.includes(d) && !issues.get(d)?.done && issues.has(d)) out.push(`${id}: 의존 행의 ${d}이(가) ${LIST}에 없음`);
    for (const d of KINDS.flatMap((k) => e[k]?.[CITED] ?? [])) if (!row.includes(d) && !(d.startsWith("GH-") && row.includes(byNumber.get(d.slice(3))))) out.push(`${id}: ${d}을(를) "${CITED}"의 의존이라고 적었지만 의존 행에 없음. 짐작이면 "${GUESS}"에 적을 것`);
    if (e.blocked?.[CITED] && !it.state.includes("차단")) out.push(`${id}: 상태 행에 차단이 없는데 blocked가 남아 있음`);
    for (const s of [e, ...Object.values(e.parts ?? {})].flatMap((x) => x.scope?.[CITED] ?? [])) {
      const file = s.split("#")[0];
      const name = file.replace(/\/$/, "").split("/").at(-1);
      if (![file, name, name.match(/^PRD-(?:\d|rest)/)?.[0]].some((w) => w && it.body.includes(w))) out.push(`${id}: ${s}을(를) "${CITED}"의 범위라고 적었지만 이슈 원문에 없음. 짐작이면 "${GUESS}"에 적을 것`);
    }
  }
  for (const it of issues.values()) if (it.doc && !it.mapped && !it.githubState && finished(it.state) && it.met < it.total) out.push(`${it.id}: '상태' 행은 완료인데 수용 기준이 ${it.met}/${it.total}`);
  for (const id of Object.keys(list.outside ?? {})) if (!issues.has(id)) out.push(`${id}: outside에 있지만 이슈 문서와 매핑 표에 없음`);
  for (const it of issues.values()) {
    const closedParent = CATALOG_ID.test(it.id) && it.listed && it.githubState === "CLOSED";
    if (!it.done || it.of || !(closedParent || (it.doc && it.said))) continue;
    for (const d of [...it.hard, ...it.partial]) if (issues.has(d) && !issues.get(d).done) out.push(`${it.id}: 완료로 표시됐지만 선행 ${d}가 미완`);
  }

  const state = new Map();
  const visit = (id, path) => {
    if (state.get(id) === 2 || !issues.has(id)) return;
    if (state.get(id) === 1) return void out.push(`순환 의존: ${[...path.slice(path.indexOf(id)), id].join(" → ")}`);
    state.set(id, 1);
    const it = issues.get(id);
    for (const d of it.closedPending ? it.pendingDependencies : [...it.hard, ...it.partial]) visit(d, [...path, id]);
    state.set(id, 2);
  };
  for (const id of issues.keys()) visit(id, []);
  return out;
}

/** 이 이슈를 막는 것. 없으면 빈 목록. */
export function lacks(issues, it, done = (id) => issues.get(id)?.done) {
  const dependencies = it.closedPending ? it.pendingDependencies : it.hard;
  const out = dependencies.filter((d) => !done(d)).map((d) => (issues.get(d)?.outside ? `${d}(${issues.get(d).outside})` : d));
  if (it.blocked) out.push(`결정 필요: ${it.blocked}`);
  return out;
}

const mark = (issues, id) => `${id}${issues.get(id)?.done ? " 완료" : " 미완"}`;

function main([cmd, arg]) {
  const { issues, list, byNumber } = parse(resolve(fileURLToPath(import.meta.url), "../../.."));
  if (cmd === "status") {
    const all = [...issues.values()].filter((i) => !i.outside);
    const open = all.filter((i) => !i.done && !i.closedPending);
    const row = (i) => `  ${i.id}${(i.doc || i.cmpHard) && !i.parts ? ` (${i.met}/${i.total})` : ""} ${i.title}`;
    console.log(`열린 이슈와 조각 ${open.length}`);
    console.log("\n착수 가능:");
    for (const i of open.filter((x) => x.listed && !lacks(issues, x).length)) {
      const p = i.partial.filter((d) => !issues.get(d)?.done);
      console.log(row(i) + (p.length ? ` [${p.join(", ")} 전에는 일부만. 완료로 표시할 수 없음]` : ""));
    }
    console.log("\n대기:");
    for (const i of open.filter((x) => x.listed && lacks(issues, x).length)) console.log(`${row(i)} ← ${lacks(issues, i).join(", ")}`);
    const closedPending = [...issues.values()].filter((i) => i.closedPending);
    if (closedPending.length) console.log(`\nGitHub 종료 · 선행 대기:\n${closedPending.map((i) => `${row(i)} ← ${lacks(issues, i).join(", ")}`).join("\n")}`);
    const rest = [...issues.values()].filter((i) => i.outside && !i.done && !i.closedPending);
    if (rest.length) console.log(`\n배정하지 않음:\n${rest.map((i) => `  ${i.id} ${i.title}: ${i.outside}`).join("\n")}`);
    if (unlisted(issues).length) console.log(`\n${LIST}에 없어 배정할 수 없음: ${unlisted(issues).join(", ")}`);
    if (unmapped(issues).length) console.log(`\n이슈 문서에는 완료인데 매핑 표(M*-issue-map.md)에 반영되지 않음: ${unmapped(issues).join(", ")}`);
    return 0;
  }
  const id = canonical(arg);
  const it = cmd === "show" && (issues.get(id) ?? (id.startsWith("GH-") && issues.get(byNumber.get(id.slice(3)))));
  if (it) {
    const waits = it.closedPending ? it.pendingDependencies : [...it.hard, ...it.partial];
    const e = list.issues?.[it.of ?? it.id];
    const from = (x) => [CITED, GUESS].flatMap((k) => (x?.[k]?.length ? `${x[k].join(", ")} (${k})` : [])).join("; ");
    console.log(it.body);
    if (it.cmpHard) console.log(`\n수용 기준 ${it.met}/${it.total}`);
    if (it.githubState) console.log(`\nGitHub #${it.github}: ${it.githubState} (${LIST} 스냅샷)`);
    console.log(`\n선행: ${waits.map((d) => mark(issues, d)).join(", ") || "없음"}`);
    console.log(`이 이슈를 기다리는 이슈: ${[...issues.values()].filter((i) => i.hard.includes(it.id) || i.partial.includes(it.id)).map((i) => i.id).join(", ") || "없음"}`);
    console.log(`\n${LIST}에 적은 것과 출처:`);
    for (const [k, name] of [["hard", "먼저 끝나야 함"], ["partial", "끝나기 전에는 일부만"], ["soft", "맞춰 볼 것"]]) if (from(e?.[k])) console.log(`  ${name}: ${from(e[k])}`);
    console.log(`  쓰기 범위: ${from(it.of ? e.parts[it.id.slice(it.of.length)].scope : e?.scope) || "없음"}`);
    if (it.note) console.log(`  참고: ${it.note}`);
    if (it.blocked) console.log(`  결정 필요: ${it.blocked}`);
    return 0;
  }
  console.error(cmd === "show" ? `이슈 ${arg ?? "(ID 없음)"}을(를) 찾지 못함` : "사용법: issues.mjs status | show <이슈 ID>");
  return 2;
}

/** 사람이 적은 ID를 고른다: m2-05A → M2-05a, #33 → GH-33. */
export function canonical(raw) {
  const s = String(raw ?? "").trim().toUpperCase().replace(/^#(?=\d+$)/, "GH-");
  return s.replace(/(?<=\d)([A-Z])$/, (c) => c.toLowerCase());
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`실행 실패: ${e.message}`);
    process.exitCode = 2;
  }
}
