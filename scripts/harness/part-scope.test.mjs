import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { INTEGRATION, git, run } from "./checks.mjs";
import { LIST } from "./issues.mjs";

const owner = "GH-901";
const parent = "GH-902";
const peer = `${parent}a`;
const parentScope = `${LIST}#${parent}`;
const newPart = `${parentScope}b`;
const scope = (...paths) => ({ "\uCD94\uC815": paths });
const part = (title) => ({ title, size: "S", scope: scope("peer/") });

function fresh(t, ownerPaths = ["owner/"]) {
  const root = mkdtempSync(join(tmpdir(), "rete part scope "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (name, value) => writeFileSync(join(root, name), JSON.stringify(value, null, 2));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "test");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "config", "core.hooksPath", join(root, "no-hooks"));
  for (const name of ["parallel.mjs", "new-part-scope.mjs", "checks.mjs", "issues.mjs", "scopes.mjs"]) {
    const path = join(root, "scripts/harness", name);
    mkdirSync(dirname(path), { recursive: true });
    cpSync(new URL(name, import.meta.url), path);
  }
  const baseline = {
    githubStates: { 901: "OPEN", 902: "OPEN" },
    outside: { [parent]: "Aggregate fixture" },
    issues: {
      [owner]: { github: 901, title: "Owner", scope: scope(...ownerPaths) },
      [parent]: {
        github: 902, title: "Parent", scope: scope("parent/"),
        parts: { a: part("Existing adjacent part") },
      },
    },
  };
  writeFileSync(join(root, ".gitignore"), "/.lanes/\n");
  const commit = () => {
    git(root, "add", "--", LIST);
    git(root, "commit", "-qm", "fixture catalog");
  };
  write(LIST, baseline);
  git(root, "add", "--", ".gitignore", "scripts/harness");
  commit();

  return {
    baseline,
    cli(code, ...args) {
      const result = run(process.execPath, ["scripts/harness/parallel.mjs", ...args], root);
      assert.equal(result.code, code, `${args.join(" ")}\n${result.out}${result.err}`);
      return result.out + result.err;
    },
    state: (id) => readFileSync(join(root, ".git", "rete-lanes", `${id}.json`), "utf8"),
    tracked: () => git(root, "show", `${INTEGRATION}:${LIST}`),
    edit: (id, list) => write(join(".lanes", id, LIST), list),
    integrate(list) {
      write(LIST, list);
      commit();
      git(root, "branch", "-f", INTEGRATION, "HEAD");
    },
  };
}

test("widen reserves a single absent part beside an active sibling", (t) => {
  const r = fresh(t);
  r.cli(0, "start", owner, "--explicit-scope");
  r.cli(0, "start", peer);
  const tracked = r.tracked();
  const peerState = r.state(peer);
  r.cli(1, "widen", owner, newPart, "--approved");
  r.cli(1, "widen", peer, newPart);
  r.cli(0, "widen", owner, parentScope);
  for (const path of [`${parentScope}B`, `${parentScope}bb`, `${LIST}#GH-903a`, "docs/prd/M9-issues.md#M9-01a"]) {
    r.cli(1, "widen", owner, path);
  }
  r.cli(1, "widen", owner, newPart, `${parentScope}c`);
  assert.match(r.cli(1, "widen", owner, `${parentScope}a`), new RegExp(peer));
  r.cli(1, "start", parent);
  r.cli(1, "start", `${parent}b`);

  const list = structuredClone(r.baseline);
  list.issues[parent].parts.b = part("New part");
  r.edit(owner, list);
  assert.match(r.cli(1, "scope", owner), /issues\.json#GH-902b/);
  r.cli(0, "widen", owner, newPart);
  assert.deepEqual(JSON.parse(r.state(owner)).widened, [parentScope, newPart]);
  assert.equal(r.state(peer), peerState);
  assert.equal(r.tracked(), tracked);
  r.cli(0, "scope", owner);
  r.edit(peer, list);
  assert.match(r.cli(1, "scope", peer), /issues\.json#GH-902b/);

  list.issues[parent].parts.a.title = "Adjacent edit";
  list.issues[parent].parts.c = part("Unreserved addition");
  list.githubStates[902] = "CLOSED";
  r.edit(owner, list);
  const result = r.cli(1, "scope", owner);
  assert.match(result, /issues\.json#GH-902a/);
  assert.match(result, /issues\.json#GH-902c/);
  assert.match(result, /issues\.json#githubStates/);
});

test("widen rejects another lane's explicit claim to the absent section", (t) => {
  const r = fresh(t, [newPart]);
  r.cli(0, "start", owner);
  r.cli(0, "start", peer);
  r.cli(1, "widen", owner, newPart);
  r.cli(0, "widen", peer, parentScope);
  assert.match(r.cli(1, "widen", peer, newPart), new RegExp(owner));
});

test("widen requires explicit parent ownership even in the parent's own lane", (t) => {
  const r = fresh(t);
  r.cli(0, "start", owner);
  const list = structuredClone(r.baseline);
  delete list.outside[parent];
  delete list.issues[parent].parts;
  r.integrate(list);
  r.cli(0, "start", parent);
  const state = r.state(parent);
  r.cli(1, "widen", parent, `${parentScope}c`);
  assert.equal(r.state(parent), state);
});

test("widen reads the current integration parent even when the lane still sees OPEN", async (t) => {
  const changes = {
    closed: (list) => { list.githubStates[902] = "CLOSED"; },
    blocked: (list) => { list.issues[parent].blocked = scope("Decision pending"); },
    dependency: (list) => { list.issues[parent].hard = scope(owner); },
    "missing state": (list) => { delete list.githubStates[902]; },
    "missing parent": (list) => { delete list.issues[parent]; },
  };
  for (const [name, change] of Object.entries(changes)) {
    await t.test(name, (subtest) => {
      const r = fresh(subtest);
      r.cli(0, "start", owner);
      r.cli(0, "widen", owner, parentScope);
      const state = r.state(owner);
      const changed = structuredClone(r.baseline);
      change(changed);
      r.integrate(changed);
      r.cli(1, "widen", owner, newPart, "--approved");
      assert.equal(r.state(owner), state);
    });
  }
});
