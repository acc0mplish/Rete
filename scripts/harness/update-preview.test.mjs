import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { collect, ISSUE_DOC, lacks, LIST, MAP_DOC, parse } from "./issues.mjs";

const root = new URL("../../", import.meta.url);
const { issues, list } = parse(fileURLToPath(root));
const paths = readdirSync(new URL("docs/prd/", root))
  .map((name) => `docs/prd/${name}`)
  .filter((path) => ISSUE_DOC.test(path) || MAP_DOC.test(path));
const docs = new Map(paths.map((path) => [path, readFileSync(new URL(path, root), "utf8")]));
const id = "CMP-10";
const hard = ["M2-08", "M2-09", "M2-10"];
const partial = ["CMP-05", "CMP-09"];
const required = [...hard, ...partial];

function withStates(states) {
  const catalog = { ...list, githubStates: states };
  return collect(paths, (path) => path === LIST ? JSON.stringify(catalog) : docs.get(path)).issues;
}

function openPreview() {
  return {
    ...list.githubStates,
    70: "OPEN",
    49: "CLOSED",
    50: "CLOSED",
    51: "CLOSED",
    65: "OPEN",
    66: "OPEN",
  };
}

test("PRD-501 maps update prerequisites to the official local GitHub snapshot", () => {
  const mappings = [
    [id, "70"], ["M2-08", "49"], ["M2-09", "50"], ["M2-10", "51"],
    ["CMP-05", "65"], ["CMP-09", "66"],
  ];
  for (const [issueId, number] of mappings) {
    const issue = issues.get(issueId);
    const state = list.githubStates[number];
    assert.equal(issue.github, number);
    assert.ok(state === "OPEN" || state === "CLOSED", `Missing snapshot state for #${number}`);
    assert.equal(issue.githubState, state);
  }
  assert.deepEqual(issues.get(id).hard, hard);
  assert.deepEqual(issues.get(id).partial, partial);
});

test("PRD-501 open update preview still requires each M2 packaging and signing gate", () => {
  for (const missing of [undefined, ...hard]) {
    const states = openPreview();
    if (missing) states[issues.get(missing).github] = "OPEN";
    const graph = withStates(states);
    const update = graph.get(id);
    assert.equal(update.githubState, "OPEN");
    assert.equal(update.done, false);
    assert.equal(update.closedPending, undefined);
    for (const edge of partial) assert.equal(graph.get(edge).done, false, edge);
    assert.deepEqual(lacks(graph, update), missing ? [missing] : []);
  }
});

test("PRD-501 GitHub closure cannot complete the update with unmet prerequisites", () => {
  for (const missing of [undefined, ...hard]) {
    const states = { ...openPreview(), 70: "CLOSED" };
    if (missing) states[issues.get(missing).github] = "OPEN";
    const graph = withStates(states);
    const update = graph.get(id);
    assert.equal(update.githubState, "CLOSED");
    assert.equal(update.closedPending, true);
    assert.equal(update.done, false);
    assert.deepEqual(update.pendingDependencies, required);
    assert.deepEqual(lacks(graph, update), missing ? [missing, ...partial] : partial);
  }
});

test("PRD-501 missing prerequisite snapshot states keep a closed update pending", () => {
  const states = { ...openPreview(), 70: "CLOSED" };
  delete states[65];
  delete states[66];
  const graph = withStates(states);
  const update = graph.get(id);
  for (const edge of partial) assert.equal(graph.get(edge).awaitingGithubState, true, edge);
  assert.equal(update.closedPending, true);
  assert.equal(update.done, false);
  assert.deepEqual(lacks(graph, update), partial);
});
