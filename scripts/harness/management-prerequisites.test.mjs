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
};
const entries = Object.entries(parts);
const ids = entries.map(([letter]) => epic + letter);
const graphFor = (catalog) =>
  collect(paths, (path) => path === LIST ? JSON.stringify(catalog) : docs.get(path)).issues;

test("PRD-676 and PRD-696 register exactly five synthetic GH-54 parts with precise scopes", () => {
  const catalog = structuredClone(list);
  const graph = graphFor(catalog);
  const parent = graph.get(epic);
  assert.deepEqual(parent.parts, ids);
  assert.equal(parent.outside, list.outside[epic]);
  assert.ok(parent.outside);
  assert.deepEqual(parent.scope, ["docs/prd/remote-features/README.md"]);
  assert.deepEqual(parent.hard, ids);
  for (const [letter, { title, scope }] of entries) {
    const id = epic + letter;
    const definition = catalog.issues[epic].parts[letter];
    const part = graph.get(id);
    const keys = ["note", "scope", "title"];
    if (letter === "e") {
      keys.unshift("after");
      assert.deepEqual(definition.after, ["d"], id);
    } else {
      assert.equal(definition.done, true, id);
      keys.unshift("done");
    }
    assert.deepEqual(Object.keys(definition).sort(), keys, id);
    assert.equal(part.of, epic, id);
    assert.equal(part.github, "54", id);
    assert.equal(part.title, title, id);
    assert.deepEqual(part.scope, scope, id);
    assert.deepEqual(definition.scope, { ["\ucd94\uc815"]: scope }, id);
    assert.deepEqual(part.hard, letter === "e" ? ["GH-54d"] : [], id);
    assert.deepEqual(part.partial, [], id);
    assert.deepEqual(part.soft, [], id);
    assert.equal(part.note, "Local synthetic fixtures only. Grants no authority to users or organizations and confers no production or release approval.", id);
    assert.equal(part.outside, undefined, id);
    assert.equal(Object.hasOwn(catalog.issues, id), false, id);
    assert.equal(Object.hasOwn(catalog.outside, id), false, id);
  }
});

test("PRD-676 local prerequisite completion keeps the epic open and preserves the M3 gate", () => {
  const catalog = structuredClone(list);
  const definitions = catalog.issues[epic].parts;
  catalog.githubStates["54"] = "OPEN";
  for (const [letter] of entries) definitions[letter].done = false;
  const originalGate = issues.get("CMP-24");
  assert.equal(originalGate.github, "55");
  assert.equal(originalGate.githubState, "OPEN");
  assert.equal(originalGate.done, false);
  assert.match(originalGate.blocked, /M3/);
  assert.deepEqual(originalGate.hard, []);
  assert.deepEqual(originalGate.partial, ["M2-11"]);
  assert.equal(issues.get("GH-115").github, "115");
  assert.deepEqual(issues.get("GH-115").hard, ["CMP-24"]);

  function verifyProgress(snapshot, remaining) {
    const graph = graphFor(snapshot);
    const parent = graph.get(epic);
    assert.equal(parent.githubState, "OPEN");
    assert.equal(parent.done, false);
    assert.deepEqual(lacks(graph, parent), remaining);
    for (const id of ids) {
      const part = graph.get(id);
      assert.equal(part.githubState, "OPEN", id);
      assert.equal(part.done, !remaining.includes(id), id);
      assert.deepEqual(lacks(graph, part), id === "GH-54e" && remaining.includes("GH-54d") ? ["GH-54d"] : [], id);
    }
    const gate = graph.get("CMP-24");
    assert.equal(gate.githubState, "OPEN");
    assert.equal(gate.done, false);
    assert.equal(gate.blocked, originalGate.blocked);
    assert.deepEqual(gate.hard, originalGate.hard);
    assert.deepEqual(gate.partial, originalGate.partial);
    assert.ok(lacks(graph, graph.get("GH-115")).includes("CMP-24"));
  }

  verifyProgress(catalog, ids);
  for (const [index, [letter]] of entries.entries()) {
    definitions[letter].done = true;
    verifyProgress(catalog, ids.slice(index + 1));
  }
  catalog.githubStates["54"] = "CLOSED";
  const closed = graphFor(catalog);
  assert.equal(closed.get(epic).githubState, "CLOSED");
  assert.equal(closed.get(epic).done, true);
  assert.equal(closed.get("CMP-24").done, false);
  assert.equal(closed.get("CMP-24").blocked, originalGate.blocked);
  assert.ok(lacks(closed, closed.get("GH-115")).includes("CMP-24"));

  for (let mask = 0; mask < 2 ** entries.length; mask++) {
    const snapshot = structuredClone(list);
    snapshot.githubStates["54"] = "OPEN";
    const remaining = [];
    for (const [index, [letter]] of entries.entries()) {
      const done = Boolean(mask & (1 << index));
      snapshot.issues[epic].parts[letter].done = done;
      if (!done) remaining.push(ids[index]);
    }
    verifyProgress(snapshot, remaining);
    snapshot.githubStates["54"] = "CLOSED";
    const graph = graphFor(snapshot);
    const next = graph.get("GH-54e");
    assert.equal(graph.get(epic).done, true);
    assert.equal(next.done, true);
    assert.deepEqual(lacks(graph, next), []);
    assert.equal(graph.get("CMP-24").blocked, originalGate.blocked);
    assert.equal(graph.get("CMP-24").done, false);
    assert.ok(lacks(graph, graph.get("GH-115")).includes("CMP-24"));
  }
});
