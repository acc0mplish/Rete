import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { collect, lacks, LIST, parse } from "./issues.mjs";
import { whole } from "./scopes.mjs";

const { issues, list } = parse(fileURLToPath(new URL("../../", import.meta.url)));
const aggregate = "GH-105";
const child = "GH-105a";
const prerequisites = ["CMP-02", "CMP-16", "CMP-22"];
const parentScope = [
  "crates/rete-link/src/collaboration/",
  "crates/rete-proto/src/collaboration.rs",
  "client/src/components/CollaborationRoom.tsx",
];
const childScope = [
  "client/src/components/RoomControlTimeline.tsx",
  "client/src/lib/room-events.ts",
  "client/src/modules/room-collaboration-entry.ts",
  "client/tests/room-timeline.test.ts",
  "client/tests/room-collaboration-build.test.ts",
  "client/tests/browser/check_room_timeline.py",
  "client/tests/browser/room-timeline.js",
  "integration/management/registry/room-control-timeline.mjs",
  "integration/management/registry/room-control.mjs",
  "integration/management/registry/room-host-history.mjs",
  "integration/management/registry/room-local-input.mjs",
  "integration/management/room-host-history.md",
  "integration/management/room-host-history.test.mjs",
  "docs/prd/PRD-639-operations.md",
];

test("PRD-653 assigns only the room acceptance child with separate section scopes", () => {
  const parent = issues.get(aggregate);
  const part = issues.get(child);
  assert.deepEqual(parent.parts, [child]);
  assert.ok(parent.outside);
  assert.deepEqual(parent.scope, parentScope);
  assert.ok(whole(parent).includes(`${LIST}#${aggregate}`));
  assert.deepEqual(parent.hard, [...prerequisites, child]);
  assert.deepEqual(parent.partial, []);
  assert.deepEqual(parent.soft, []);
  assert.equal(part.of, aggregate);
  assert.equal(part.outside, undefined);
  assert.equal(part.github, parent.github);
  assert.deepEqual(part.scope, childScope);
  assert.ok(whole(part).includes(`${LIST}#${child}`));
  assert.deepEqual(part.hard, []);
  assert.deepEqual(part.partial, []);
  assert.deepEqual(part.soft, prerequisites);
  const { done, ...definition } = list.issues[aggregate].parts.a;
  assert.deepEqual(Object.keys(definition).sort(), ["scope", "size", "title"]);
  assert.ok(done === undefined || typeof done === "boolean");
  assert.equal(Object.hasOwn(list.issues, child), false);
  assert.equal(Object.hasOwn(list.outside, child), false);
});

test("PRD-653 room acceptance progresses from open through pending dependencies to closure", () => {
  const parent = structuredClone(list.issues[aggregate]);
  parent.parts.a.done = false;
  const entries = { [aggregate]: parent };
  const githubStates = { [parent.github]: "OPEN" };
  const required = [...prerequisites, child];
  // Independent fixture leaves isolate the three direct edges of the real parent.
  for (const id of prerequisites) {
    const { github, title } = list.issues[id];
    entries[id] = { github, title };
    githubStates[github] = "OPEN";
  }
  const graph = () => collect([], () => JSON.stringify({ issues: entries, githubStates })).issues;
  const open = graph();
  assert.equal(open.get(aggregate).githubState, "OPEN");
  assert.equal(open.get(aggregate).done, false);
  assert.equal(open.get(child).done, false);
  assert.deepEqual(lacks(open, open.get(child)), []);
  assert.deepEqual(lacks(open, open.get(aggregate)), required);

  parent.parts.a.done = true;
  const accepted = graph();
  assert.equal(accepted.get(child).done, true);
  assert.equal(accepted.get(aggregate).done, false);
  assert.deepEqual(lacks(accepted, accepted.get(aggregate)), prerequisites);

  githubStates[parent.github] = "CLOSED";
  for (const missing of prerequisites) {
    for (const id of prerequisites) githubStates[entries[id].github] = id === missing ? "OPEN" : "CLOSED";
    const pending = graph();
    const issue = pending.get(aggregate);
    assert.equal(issue.githubState, "CLOSED", missing);
    assert.equal(issue.done, false, missing);
    assert.equal(issue.closedPending, true, missing);
    assert.deepEqual(issue.pendingDependencies, required, missing);
    assert.equal(pending.get(child).done, false, missing);
    assert.equal(pending.get(child).closedPending, true, missing);
    // Even if the child is counted complete, the aggregate still lacks this CMP edge.
    assert.deepEqual(lacks(pending, issue, (id) => id === child || pending.get(id).done), [missing]);
  }

  for (const id of prerequisites) githubStates[entries[id].github] = "CLOSED";
  const settled = graph();
  assert.equal(settled.get(child).done, true);
  assert.equal(settled.get(aggregate).done, true);
  assert.equal(settled.get(aggregate).closedPending, undefined);
  assert.deepEqual(lacks(settled, settled.get(aggregate)), []);
});
