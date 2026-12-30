import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { collect, ISSUE_DOC, lacks, LIST, MAP_DOC, parse } from "./issues.mjs";
import "./update-preview.test.mjs";

const root = new URL("../../", import.meta.url);
const { issues, list, byNumber } = parse(fileURLToPath(root));
const paths = readdirSync(new URL("docs/prd/", root))
  .map((name) => `docs/prd/${name}`)
  .filter((path) => ISSUE_DOC.test(path) || MAP_DOC.test(path));
const docs = new Map(paths.map((path) => [path, readFileSync(new URL(path, root), "utf8")]));

function withCatalog(catalog) {
  return collect(paths, (path) => path === LIST ? JSON.stringify(catalog) : docs.get(path)).issues;
}

// PRD-461 baseline. Each row lists the original hard, partial, and soft edges.
const pilots = {
  "CMP-05": [["CMP-01", "CMP-24", "CMP-25", "CMP-40"], [], ["GH-32"]],
  "CMP-22": [["CMP-05", "CMP-25", "GH-35", "GH-36"]],
  "CMP-31": [["CMP-05", "CMP-22"]],
  "CMP-32": [["CMP-22"]],
  "CMP-33": [["CMP-22", "CMP-25"]],
  "CMP-34": [["CMP-22", "CMP-25"], ["M2-01"]],
  "CMP-35": [["CMP-05", "CMP-22"], [], ["CMP-34"]],
  "CMP-36": [["CMP-01", "CMP-22"]],
  "CMP-37": [["CMP-02", "CMP-16", "CMP-22", "CMP-25"]],
  "CMP-41": [["CMP-05", "CMP-10", "CMP-39"]],
  "GH-105": [["CMP-02", "CMP-16", "CMP-22"]],
  "GH-108": [["CMP-05", "CMP-25"], ["M2-11"]],
  "GH-110": [["CMP-05", "CMP-25"], ["M2-11"]],
  "GH-116": [["CMP-41", "CMP-43"], ["CMP-05", "CMP-07", "CMP-24", "CMP-25"]],
  "GH-117": [["GH-116", "CMP-41"]],
  "GH-119": [["CMP-02", "CMP-16", "CMP-22"]],
  "GH-120": [["GH-119"]],
  "GH-121": [["GH-120"]],
  "GH-122": [["GH-120"]],
  "GH-123": [["CMP-16", "CMP-02", "CMP-22"]],
  "GH-124": [["GH-120"], [], ["GH-112"]],
  "GH-125": [["GH-119"]],
  "GH-128": [["CMP-42"]],
  "GH-129": [["CMP-34"]],
};
const entries = Object.entries(pilots);
const sorted = (ids) => [...ids].sort();
const canonical = (id) => issues.has(id) ? id : byNumber.get(id.slice(3)) ?? id;
const displayed = (graph, id) => graph.get(id).outside ? `${id}(${graph.get(id).outside})` : id;
const roomAggregate = "GH-105";
const roomPart = "GH-105a";

function openPilots() {
  const catalog = structuredClone(list);
  catalog.issues[roomAggregate].parts.a.done = false;
  const openIds = new Set(entries.flatMap(([id, [hard, partial = []]]) => [id, ...hard, ...partial]));
  for (const raw of openIds) {
    const id = canonical(raw);
    const issue = issues.get(id);
    assert.ok(issue, `${raw}: unknown prerequisite`);
    // Give legacy GH rows a snapshot key in the synthetic catalog.
    const number = issue.github ?? id.match(/^GH-(\d+)$/)?.[1];
    assert.ok(number, `${id}: missing GitHub number`);
    if (!issue.github) catalog.issues[id] = { ...catalog.issues[id], github: Number(number) };
    catalog.githubStates[number] = "OPEN";
  }
  return catalog;
}

test("PRD-461 changes exactly the selected prerequisite sets and preserves evidence groups", () => {
  assert.equal(entries.length, 24);
  const after = openPilots();
  const before = structuredClone(after);
  for (const [id, [hard, partial = [], soft = []]] of entries) {
    const category = id.startsWith("CMP-") ? "문서" : "추정";
    const group = (edges) => edges.length ? { [category]: edges } : undefined;
    const entry = list.issues[id];
    assert.deepEqual(entry.hard, undefined, `${id}: hard`);
    assert.deepEqual(entry.partial, group([...partial, ...hard]), `${id}: partial`);
    assert.deepEqual(entry.soft, group(soft), `${id}: soft`);
    before.issues[id].hard = group(hard);
    before.issues[id].partial = group(partial);
  }
  const original = withCatalog(before);
  const local = withCatalog(after);
  for (const [id, [hard, partial = [], soft = []]] of entries) {
    const old = original.get(id);
    const pilot = local.get(id);
    if (id === roomAggregate) {
      const required = hard.map(canonical);
      assert.deepEqual(old.hard, [...required, roomPart], id);
      assert.deepEqual(pilot.hard, old.hard, id);
      assert.deepEqual(old.partial, [], id);
      assert.deepEqual(pilot.partial, [], id);
      assert.deepEqual(old.soft, [], id);
      assert.deepEqual(pilot.soft, old.soft, id);
      assert.deepEqual(lacks(local, pilot), [...required, roomPart].map((edge) => displayed(local, edge)), id);
      assert.deepEqual(original.get(roomPart).hard, required, roomPart);
      assert.deepEqual(local.get(roomPart).hard, [], roomPart);
      assert.deepEqual(local.get(roomPart).soft, required, roomPart);
      assert.deepEqual(lacks(local, local.get(roomPart)), [], roomPart);
      assert.equal(pilot.done, false, id);
      continue;
    }
    assert.deepEqual(old.hard, hard.map(canonical), id);
    assert.deepEqual(old.partial, partial.map(canonical), id);
    assert.deepEqual(pilot.hard, [], id);
    assert.deepEqual(pilot.partial, [...partial, ...hard].map(canonical), id);
    assert.deepEqual(old.soft, soft.map(canonical), id);
    assert.deepEqual(pilot.soft, old.soft, id);
    assert.deepEqual(lacks(original, old), old.hard.map((edge) => displayed(original, edge)), id);
    assert.deepEqual(lacks(local, pilot), [], id);
    assert.equal(pilot.done, false, id);
  }
});

test("PRD-461 GitHub closure cannot bypass any original hard or partial prerequisite", () => {
  const open = openPilots();
  for (const [id, [hard, partial = []]] of entries) {
    const catalog = structuredClone(open);
    catalog.githubStates[issues.get(id).github] = "CLOSED";
    const graph = withCatalog(catalog);
    const pilot = graph.get(id);
    const required = [...hard, ...partial].map(canonical);
    if (id === roomAggregate) required.push(roomPart);
    assert.equal(pilot.githubState, "CLOSED", id);
    assert.equal(pilot.closedPending, true, id);
    assert.equal(pilot.done, false, id);
    assert.deepEqual(sorted(pilot.pendingDependencies), sorted(required), id);
    for (const edge of required) assert.equal(graph.get(edge).done, false, `${id}: ${edge}`);
    assert.deepEqual(sorted(lacks(graph, pilot)), sorted(required.map((edge) => displayed(graph, edge))), id);
  }
});

test("PRD-461 preserves unselected dependencies, exclusions, and release gates", () => {
  const catalog = structuredClone(list);
  const management = catalog.issues["GH-54"];
  const letters = ["a", "b", "c", "d"];
  const addedDependencies = { f: "e", g: "d", h: "d", i: "h", j: "g", k: "f" };
  const localFollowups = {
    l: ["i"], m: ["j", "k"], n: ["l", "m"], o: ["k"], p: ["n"], q: ["k"],
    r: ["q"], s: ["q"],
  };
  assert.deepEqual(Object.keys(management.parts), [
    ...letters, "e", ...Object.keys(addedDependencies), ...Object.keys(localFollowups),
  ]);
  for (const [letter, after] of Object.entries(localFollowups)) {
    const id = `GH-54${letter}`;
    const part = management.parts[letter];
    assert.deepEqual(part.after, after, id);
    assert.deepEqual(issues.get(id).hard, after.map((edge) => `GH-54${edge}`), id);
    const optionalDone = letter === "r" || letter === "s";
    if (!optionalDone || Object.hasOwn(part, "done")) assert.equal(part.done, true, id);
    delete management.parts[letter];
  }
  for (const [letter, prerequisite] of Object.entries(addedDependencies)) {
    const id = `GH-54${letter}`;
    const part = management.parts[letter];
    assert.deepEqual(part.after, [prerequisite], id);
    assert.deepEqual(issues.get(id).hard, [`GH-54${prerequisite}`], id);
    assert.equal(part.done, true, id);
    delete management.parts[letter];
  }
  assert.deepEqual(Object.keys(management.parts.e).sort(), ["after", "done", "note", "scope", "title"]);
  assert.equal(management.parts.e.done, true);
  assert.deepEqual(management.parts.e.after, ["d"]);
  assert.deepEqual(issues.get("GH-54e").hard, ["GH-54d"]);
  delete management.parts.e;
  for (const letter of letters) {
    assert.equal(management.parts[letter].done, true, `GH-54${letter}`);
    assert.equal(Object.hasOwn(management.parts[letter], "after"), false, `GH-54${letter}`);
    delete management.parts[letter];
  }
  // Pre-PRD-461 projection of every unselected dependency and blocker.
  const unchanged = Object.entries(catalog.issues)
    .filter(([id]) => !Object.hasOwn(pilots, id))
    .map(([id, { hard, partial, soft, blocked, parts }]) => [
      id, hard, partial, soft, blocked,
      Object.entries(parts ?? {}).map(([letter, part]) => [letter, part.after]),
    ]);
  const baseline = unchanged.map((row) => {
    if (row[0] !== "CMP-10") return row;
    const hard = ["M2-08", "M2-09", "M2-10"];
    const partial = ["CMP-05", "CMP-09"];
    assert.deepEqual(row, ["CMP-10", { "문서": hard }, { "문서": partial }, undefined, undefined, []]);
    return ["CMP-10", { "문서": [...partial, ...hard] }, undefined, undefined, undefined, []];
  });
  const digest = createHash("sha256").update(JSON.stringify([baseline, catalog.outside])).digest("hex");
  assert.equal(digest, "63b1a7c566d74205a8198110833302f277845b7c4c210634e4f08a3837fc5efd",
    "Unselected dependency, blocker, part ordering, or exclusion changed");
  const release = issues.get("M2-11");
  assert.equal(release.github, "52");
  assert.equal(release.githubState, "OPEN");
  assert.equal(release.done, false);
  assert.deepEqual(release.hard, [
    "M2-E01", "M2-01", "M2-02", "M2-03", "M2-04", "M2-05",
    "M2-06", "M2-07", "M2-08", "M2-09", "M2-10",
  ]);
  const m3 = issues.get("CMP-24");
  assert.equal(m3.github, "55");
  assert.equal(m3.githubState, "OPEN");
  assert.equal(m3.done, false);
  assert.ok(m3.blocked?.includes("M3"));
  assert.deepEqual(m3.partial, ["M2-11"]);
  assert.deepEqual(m3.hard, []);
  assert.deepEqual(issues.get("GH-115").hard, ["CMP-24"]);
  assert.ok(lacks(issues, issues.get("GH-115")).includes("CMP-24"));
  assert.equal(list.githubStates["75"], "CLOSED");
  assert.equal(list.githubStates["77"], "CLOSED");
  assert.equal(list.githubStates["98"], "CLOSED");
});
