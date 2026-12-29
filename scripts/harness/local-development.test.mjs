import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { collect, ISSUE_DOC, lacks, LIST, MAP_DOC, parse } from "./issues.mjs";
import { overlap, whole } from "./scopes.mjs";

const root = new URL("../../", import.meta.url);
const gate = "M2-11";
const localIssues = ["GH-131", "GH-134", "GH-137", "GH-139", "GH-145", "GH-146"];
const { issues, list, byNumber } = parse(fileURLToPath(root));
const expandedNumbers = ["55", "64", "102", "104", "108", "109", "110", "112",
  "113", "114", "118", "130", "132", "138", "142"];
const expandedIssues = expandedNumbers.map((number) => byNumber.get(number));
const releaseIssues = [...localIssues, ...expandedIssues];

function withCatalog(catalog) {
  const paths = readdirSync(new URL("docs/prd/", root))
    .map((name) => `docs/prd/${name}`)
    .filter((path) => ISSUE_DOC.test(path) || MAP_DOC.test(path));
  return collect(paths, (path) =>
    path === LIST ? JSON.stringify(catalog) : readFileSync(new URL(path, root), "utf8")
  ).issues;
}

test("PRD-365 permits limited local development through six partial M2-11 edges", () => {
  for (const id of localIssues) {
    const entry = list.issues[id];
    assert.ok(entry?.partial?.["추정"]?.includes(gate), `${id}: missing partial.추정 edge to ${gate}`);
    const issue = issues.get(id);
    assert.ok(issue.partial.includes(gate), `${id}: missing parsed partial edge to ${gate}`);
    assert.ok(!issue.hard.includes(gate), `${id}: still has a hard edge to ${gate}`);
  }
});

test("PRD-365 local write scopes can be assigned in parallel", () => {
  const reservedStore = "client/src/lib/store.ts";
  for (const [index, id] of localIssues.entries()) {
    const issue = issues.get(id);
    assert.ok(issue?.scope.length, `${id}: missing write scope`);
    const scope = whole(issue);
    assert.deepEqual(overlap(scope, [reservedStore]), [], `${id}: store.ts is reserved for integration`);
    for (const other of localIssues.slice(index + 1)) {
      assert.deepEqual(overlap(scope, whole(issues.get(other))), [], `${id} overlaps ${other}`);
    }
  }

  const cursor = issues.get("GH-131");
  const dedicated = cursor.scope.filter((path) => /\/cursor-?echo[.-]/i.test(path));
  assert.ok(dedicated.some((path) => /\.(?:ts|tsx)$/.test(path) && !/\.test\./.test(path)),
    "GH-131 needs dedicated cursor-echo source");
  assert.ok(dedicated.some((path) => /\.test\.[cm]?[jt]sx?$/.test(path)),
    "GH-131 needs dedicated cursor-echo tests");
  assert.deepEqual(overlap(whole(cursor), [
    "client/src/lib/cursor.ts",
    "client/src/lib/input.ts",
    "client/src/components/SessionView.tsx",
  ]), [], "GH-131 must keep the cursor experiment isolated");
});

test("PRD-404 moves the direct M2-11 edges to partial in their original evidence groups", () => {
  for (const [index, number] of expandedNumbers.entries()) {
    const id = expandedIssues[index];
    const origin = number === "55" || number === "64" ? "문서" : "추정";
    assert.ok(list.issues[id]?.partial?.[origin]?.includes(gate),
      `#${number}: missing partial.${origin} edge to ${gate}`);
    const issue = issues.get(id);
    assert.ok(issue.partial.includes(gate), `${id}: missing parsed partial edge to ${gate}`);
    assert.ok(!issue.hard.includes(gate), `${id}: still has a hard edge to ${gate}`);
  }
});

test("an incomplete M2-11 holds simulated GitHub closures and their downstream child", () => {
  const catalog = structuredClone(list);
  const gateNumber = issues.get(gate).github;
  assert.equal(gateNumber, "52");
  catalog.githubStates[gateNumber] = "OPEN";
  for (const id of releaseIssues) catalog.githubStates[issues.get(id).github] = "OPEN";
  const open = withCatalog(catalog);
  for (const id of releaseIssues) {
    assert.ok(!lacks(open, open.get(id)).includes(gate), `${id}: local work must not wait for ${gate}`);
  }
  for (const id of releaseIssues) catalog.githubStates[issues.get(id).github] = "CLOSED";

  let childNumber = 1_000_000;
  while (byNumber.has(String(childNumber)) || Object.hasOwn(catalog.githubStates, childNumber)) {
    childNumber++;
  }
  const childId = `GH-${childNumber}`;
  catalog.issues[childId] = {
    github: childNumber,
    title: "Downstream release",
    hard: { "추정": releaseIssues },
  };
  catalog.githubStates[childNumber] = "CLOSED";

  const pending = withCatalog(catalog);
  assert.equal(pending.get(gate).done, false);
  for (const id of releaseIssues) {
    const issue = pending.get(id);
    assert.equal(issue.done, false, id);
    assert.equal(issue.closedPending, true, id);
    assert.ok(issue.pendingDependencies.includes(gate), `${id}: release must wait for ${gate}`);
  }
  const child = pending.get(childId);
  assert.equal(child.done, false);
  assert.equal(child.closedPending, true);
  const missing = lacks(pending, child);
  for (const id of releaseIssues) {
    assert.ok(missing.includes(id), `${childId}: release must wait for ${id}`);
  }
});

test("local development preserves the other release, security, and organization prerequisites", () => {
  assert.ok(issues.get("CMP-24")?.blocked?.includes("M3 정책·감사 게이트"));
  const prerequisites = [
    ["GH-108", "partial", ["CMP-05", "CMP-25"]],
    ["GH-110", "partial", ["CMP-05", "CMP-25"]],
    ["GH-112", "soft", ["GH-124"]],
    ["GH-115", "hard", ["CMP-24"]],
    ["GH-116", "partial", ["CMP-41", "CMP-43"]],
    ["GH-116", "partial", ["CMP-05", "CMP-07", "CMP-24", "CMP-25"]],
    ["GH-117", "partial", ["GH-116", "CMP-41"]],
    ["GH-128", "partial", ["CMP-42"]],
    ["GH-147", "hard", ["GH-141"]],
    ["CMP-25", "hard", [byNumber.get("34") ?? "GH-34"]],
    ["CMP-25", "partial", ["CMP-24"]],
  ];
  for (const [id, kind, dependencies] of prerequisites) {
    for (const dependency of dependencies) {
      assert.ok(issues.get(id)?.[kind].includes(dependency), `${id}: missing ${kind} edge to ${dependency}`);
    }
  }
});

// Frozen direct hard dependencies from issues.json before PRD-442.
const pilotDependencies = {
  "CMP-02": ["CMP-18", "CMP-23", "CMP-24"],
  "CMP-06": ["CMP-18", "CMP-24"],
  "CMP-07": ["CMP-06"],
  "CMP-14": ["CMP-07"],
  "CMP-15": ["CMP-07"],
  "CMP-16": ["CMP-02", "CMP-22"],
  "CMP-18": ["CMP-23", "CMP-24"],
  "CMP-40": ["CMP-06", "CMP-24"],
  "CMP-42": ["CMP-22"],
  "CMP-43": ["CMP-07", "CMP-39"],
  "CMP-44": ["CMP-14", "CMP-15"],
};

test("PRD-442 pilots can start independently with their original prerequisites open", () => {
  const catalog = structuredClone(list);
  const entries = Object.entries(pilotDependencies);
  for (const [id, dependencies] of entries) {
    const entry = list.issues[id];
    assert.deepEqual(Object.keys(entry.partial ?? {}), ["문서"], id);
    assert.deepEqual([...entry.partial["문서"]].sort(), [...dependencies].sort(), id);
    for (const openId of [id, ...dependencies]) {
      catalog.githubStates[issues.get(openId).github] = "OPEN";
    }
  }
  catalog.githubStates["52"] = "OPEN";
  const open = withCatalog(catalog);
  for (const [id, dependencies] of entries) {
    const pilot = open.get(id);
    assert.deepEqual([...pilot.partial].sort(), [...dependencies].sort(), id);
    assert.deepEqual(pilot.hard, [], id);
    assert.equal(pilot.done, false, id);
    assert.ok(pilot.scope.length, `${id}: missing write scope`);
    assert.deepEqual(lacks(open, pilot), [], id);
  }
  const m3 = open.get("CMP-24");
  assert.equal(m3.github, "55");
  assert.match(m3.blocked ?? "", /M3 정책·감사 게이트/);
  assert.ok(m3.partial.includes(gate));
  const release = open.get(gate);
  assert.equal(release.github, "52");
  assert.deepEqual([...release.hard].sort(), [
    "M2-01", "M2-02", "M2-03", "M2-04", "M2-05", "M2-06",
    "M2-07", "M2-08", "M2-09", "M2-10", "M2-E01",
  ]);
});

test("PRD-442 keeps each closed pilot pending with any single direct prerequisite open", () => {
  for (const [id, dependencies] of Object.entries(pilotDependencies)) {
    for (const prerequisite of dependencies) {
      const catalog = structuredClone(list);
      catalog.githubStates[issues.get(id).github] = "CLOSED";
      for (const dependency of dependencies) {
        catalog.githubStates[issues.get(dependency).github] =
          dependency === prerequisite ? "OPEN" : "CLOSED";
      }
      const pilot = withCatalog(catalog).get(id);
      const label = `${id} with ${prerequisite} open`;
      assert.equal(pilot.closedPending, true, label);
      assert.equal(pilot.done, false, label);
      assert.deepEqual([...pilot.pendingDependencies].sort(), [...dependencies].sort(), label);
    }
  }
});
