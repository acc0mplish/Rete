import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { collect, ISSUE_DOC, lacks, LIST, MAP_DOC, parse } from "./issues.mjs";
import { followups } from "./management-followups.mjs";

const root = new URL("../../", import.meta.url);
const { issues, list } = parse(fileURLToPath(root));
const paths = readdirSync(new URL("docs/prd/", root))
  .map((name) => `docs/prd/${name}`)
  .filter((path) => ISSUE_DOC.test(path) || MAP_DOC.test(path));
const docs = new Map(paths.map((path) => [path, readFileSync(new URL(path, root), "utf8")]));
const epic = "GH-54";
const parts = {
  a: {
    title: "M3 registered policy lifecycle and immediate deny",
    scope: [
      "crates/rete-module/src/policy/managed_lifecycle.rs",
      "crates/rete-module/src/policy/mod.rs",
      "crates/rete-module/tests/managed_policy_lifecycle.rs",
      "docs/prd/PRD-661-operations.md",
    ],
  },
  b: {
    title: "M3 local audit ingestion",
    scope: [
      "integration/management/registry/policy-audit-intake.mjs",
      "integration/management/policy-audit-intake.test.mjs",
      "integration/management/policy-audit-intake.md",
      "docs/prd/PRD-662-operations.md",
    ],
  },
  c: {
    title: "M3 stale exception eligibility admin receipt",
    scope: [
      "crates/rete-module/src/policy/exception_review.rs",
      "crates/rete-module/src/policy/exception_review/receipt.rs",
      "crates/rete-module/tests/organization_policy_timing/exception_receipt.rs",
      "crates/rete-module/tests/organization_policy_timing.rs",
      "docs/prd/PRD-663-operations.md",
    ],
  },
  d: {
    title: "Local organization directory, recovery and scoped console checks",
    scope: [
      "integration/management/organization/",
      "integration/management/organization-directory.test.mjs",
      "integration/management/organization-recovery.test.mjs",
      "integration/management/organization-roles.test.mjs",
      "integration/management/organization-jobs.test.mjs",
      "integration/management/organization-registry.test.mjs",
      "integration/management/organization-console.test.mjs",
      "integration/management/organization-console.md",
      "client/management/organizationAccess.ts",
      "client/src/components/management/OrganizationAccess.tsx",
      "client/src/components/management/organizationAccess.css",
      "client/src/components/management/OrganizationView.tsx",
      "client/tests/management/organization-access.test.ts",
      "client/tests/browser/check_organization_access.py",
      "client/tests/browser/organization-access.js",
      "docs/prd/PRD-677-operations.md",
      "docs/prd/PRD-678-operations.md",
      "docs/prd/PRD-679-operations.md",
      "docs/prd/PRD-680-operations.md",
      "docs/prd/PRD-681-operations.md",
      "docs/prd/PRD-682-operations.md",
    ],
  },
  e: {
    after: ["d"],
    title: "Synthetic department roster, team assignment and audit checks",
    scope: [
      "integration/management/organization/teams/",
      "integration/management/organization-team-console.test.mjs",
      "integration/management/organization-team-console.md",
      "client/management/organizationTeam/",
      "client/src/components/management/teams/",
      "client/src/components/management/OrganizationView.tsx",
      "client/tests/management/organization-team-console.test.ts",
      "client/tests/browser/organization-teams.js",
      "client/tests/browser/check_organization_teams.py",
      "docs/prd/PRD-698-operations.md",
      "docs/prd/PRD-699-operations.md",
      "docs/prd/PRD-700-operations.md",
      "docs/prd/PRD-701-operations.md",
      "docs/prd/PRD-702-operations.md",
      "docs/prd/PRD-703-operations.md",
    ],
  },
  ...followups,
};
const entries = Object.entries(parts);
const ids = entries.map(([letter]) => epic + letter);
const omitWhenIncomplete = new Set(["i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s"]);
const dependencies = new Map(entries.map(([letter, { after = [] }]) =>
  [epic + letter, after.map((prerequisite) => epic + prerequisite)]));
const localNote = "Local synthetic fixtures only. Grants no authority to users or organizations and confers no production or release approval.";
const graphFor = (catalog) =>
  collect(paths, (path) => path === LIST ? JSON.stringify(catalog) : docs.get(path)).issues;

test("PRD-908 registers exactly nineteen synthetic GH-54 parts with precise scopes", () => {
  assert.deepEqual(ids, [..."abcdefghijklmnopqrs"].map((letter) => epic + letter));
  const parent = issues.get(epic);
  assert.deepEqual(parent.parts, ids);
  assert.equal(parent.outside, list.outside[epic]);
  assert.ok(parent.outside);
  assert.deepEqual(parent.scope, ["docs/prd/remote-features/README.md"]);
  assert.deepEqual(parent.hard, ids);
  for (const [letter, { title, scope, after }] of entries) {
    const id = epic + letter;
    const definition = list.issues[epic].parts[letter];
    const part = issues.get(id);
    const keys = ["note", "scope", "title"];
    if (!["r", "s"].includes(letter) || Object.hasOwn(definition, "done")) {
      keys.unshift("done");
      assert.equal(definition.done, true, id);
    }
    if (after) {
      keys.unshift("after");
      assert.deepEqual(definition.after, after, id);
    }
    assert.deepEqual(Object.keys(definition).sort(), keys, id);
    assert.equal(part.of, epic, id);
    assert.equal(part.github, "54", id);
    assert.equal(definition.title, title, id);
    assert.equal(part.title, title, id);
    assert.deepEqual(part.scope, scope, id);
    assert.deepEqual(definition.scope, { ["\ucd94\uc815"]: scope }, id);
    assert.deepEqual(part.hard, dependencies.get(id), id);
    assert.deepEqual(part.partial, [], id);
    assert.deepEqual(part.soft, [], id);
    assert.equal(definition.note, localNote, id);
    assert.equal(part.note, localNote, id);
    assert.equal(part.outside, undefined, id);
    assert.equal(Object.hasOwn(list.issues, id), false, id);
    assert.equal(Object.hasOwn(list.outside, id), false, id);
  }
});

test("PRD-908 checks every child completion combination and preserves the M3 gate", () => {
  const originalGate = issues.get("CMP-24");
  assert.equal(originalGate.github, "55");
  assert.equal(originalGate.githubState, "OPEN");
  assert.equal(originalGate.done, false);
  assert.match(originalGate.blocked, /M3/);
  assert.deepEqual(originalGate.hard, []);
  assert.deepEqual(originalGate.partial, ["M2-11"]);
  assert.equal(issues.get("GH-115").github, "115");
  assert.deepEqual(issues.get("GH-115").hard, ["CMP-24"]);

  function verifyProgress(graph, state, remaining) {
    const parent = graph.get(epic);
    const closed = state === "CLOSED";
    assert.equal(parent.githubState, state);
    assert.equal(parent.done, closed);
    assert.deepEqual(lacks(graph, parent), [...remaining]);
    for (const id of ids) {
      const part = graph.get(id);
      assert.equal(part.githubState, state, id);
      assert.equal(part.done, !remaining.has(id), id);
      assert.deepEqual(lacks(graph, part), dependencies.get(id).filter((dependency) => remaining.has(dependency)), id);
    }
    const gate = graph.get("CMP-24");
    assert.equal(gate.githubState, "OPEN");
    assert.equal(gate.done, false);
    assert.equal(gate.blocked, originalGate.blocked);
    assert.deepEqual(gate.hard, originalGate.hard);
    assert.deepEqual(gate.partial, originalGate.partial);
    assert.ok(lacks(graph, graph.get("GH-115")).includes("CMP-24"));
  }

  // Apply a completion mask using the same catalog mutation as the original snapshot loop.
  const applyMask = (snapshot, state, mask) => {
    snapshot.githubStates["54"] = state;
    for (const [index, [letter]] of entries.entries()) {
      const done = Boolean(mask & (1 << index));
      const definition = snapshot.issues[epic].parts[letter];
      if (done || !omitWhenIncomplete.has(letter)) definition.done = done;
      else delete definition.done;
    }
  };
  const fullMask = 2 ** entries.length - 1;
  const states = ["OPEN", "CLOSED"];
  // Real full-graph projections for every part incomplete and every part done, per state.
  const variants = {};
  for (const state of states) {
    variants[state] = {};
    for (const done of [false, true]) {
      const snapshot = structuredClone(list);
      applyMask(snapshot, state, done ? fullMask : 0);
      variants[state][done] = graphFor(snapshot);
    }
  }
  // All non-part nodes must be invariant to per-part flags in both states.
  const partIds = new Set(ids);
  for (const state of states) {
    const incomplete = variants[state][false];
    const complete = variants[state][true];
    assert.equal(complete.size, incomplete.size, `${state}: issue count drift`);
    for (const [id, node] of incomplete) {
      if (!partIds.has(id)) assert.deepEqual(complete.get(id), node, `${state}: non-part ${id} changed with part flags`);
    }
  }
  const cachedProjection = (state, mask) => {
    const graph = new Map(variants[state][false]);
    for (const [index, id] of ids.entries()) {
      graph.set(id, variants[state][Boolean(mask & (1 << index))].get(id));
    }
    return graph;
  };
  const masks = new Set([0, fullMask]);
  for (let index = 0; index < entries.length; index++) {
    masks.add(1 << index);
    masks.add(fullMask ^ (1 << index));
  }
  const alternating = entries.reduce((mask, _, index) => mask | (index % 2 ? 1 << index : 0), 0);
  masks.add(alternating);
  masks.add(fullMask ^ alternating);
  // Compare cached projections against full graphFor results and fail on any drift.
  const validationSnapshot = structuredClone(list);
  for (const state of states) {
    for (const mask of masks) {
      applyMask(validationSnapshot, state, mask);
      const actual = graphFor(validationSnapshot);
      const cached = cachedProjection(state, mask);
      assert.equal(cached.size, actual.size, `${state} mask ${mask}: issue count drift`);
      for (const [id, node] of actual) {
        assert.deepEqual(cached.get(id), node, `${state} mask ${mask}: ${id} drift`);
      }
    }
  }
  const openGraph = cachedProjection("OPEN", 0);
  const closedGraph = cachedProjection("CLOSED", 0);
  for (let mask = 0; mask < 2 ** entries.length; mask++) {
    const remaining = new Set();
    for (const [index, id] of ids.entries()) {
      const done = Boolean(mask & (1 << index));
      openGraph.set(id, variants.OPEN[done].get(id));
      closedGraph.set(id, variants.CLOSED[done].get(id));
      if (!done) remaining.add(id);
    }
    verifyProgress(openGraph, "OPEN", remaining);
    verifyProgress(closedGraph, "CLOSED", new Set());
  }
});
