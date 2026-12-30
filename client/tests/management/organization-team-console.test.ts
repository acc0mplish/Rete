import assert from "node:assert/strict";
import { test } from "node:test";
import { readTeamSnapshot, validTeamAlias } from "../../management/organizationTeam/model.ts";
import type { ManagementSession } from "../../src/components/management/contracts.ts";

const MAX_AGE = 5 * 60 * 1000;
const checkedAt = 1_800_000_000_000;
const directorySyncedAt = checkedAt - 60_000;
const now = checkedAt + 60_000;
const session: ManagementSession = {
  organization: { id: "org-1", label: "Synthetic Org" },
  principal: { id: "account-1", label: "Synthetic Admin", role: "admin" },
  permissions: { clients: true, organization: true },
  scopeRevision: "scope-rev-1",
  syncedAt: "2026-12-30T00:00:00.000Z",
  scope: { sites: [], groups: [], os: [] },
};
const team = { id: "team-1", label: "Support" };
const row = {
  id: "member-1", label: "Synthetic Member", alias: "합성 담당자",
  teamId: "team-1", eligibleTeamIds: ["team-1"],
};
const unassigned = { ...row, teamId: null };
const invalidUnicode = ["a\ud800b", "a\udc00b", "a\u034fb"];
function sample(overrides: Record<string, unknown> = {}) {
  return {
    organizationId: session.organization.id, principalId: session.principal.id,
    scopeRevision: session.scopeRevision, version: "version-1", checkedAt, directorySyncedAt,
    canAssign: true, canEdit: true, teams: [team], rows: [row], ...overrides,
  };
}
const read = (value: unknown, current: ManagementSession = session, at = now) => readTeamSnapshot(value, current, at);

test("accepts bound snapshots and freezes nested data", () => {
  const result = read(sample());
  assert.ok(result);
  assert.deepEqual(result, sample());
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.teams) && Object.isFrozen(result.rows));
  assert.ok(Object.isFrozen(result.teams[0]) && Object.isFrozen(result.rows[0]) &&
    Object.isFrozen(result.rows[0].eligibleTeamIds));
});

test("validates aliases, including Korean and non-null requirement", () => {
  for (const value of ["a", "Support 1", "합성 담당자", "가".repeat(60), "😀".repeat(60)]) {
    assert.equal(validTeamAlias(value), true);
    assert.ok(read(sample({ rows: [{ ...row, alias: value }] })));
  }
  for (const value of [null, undefined, "", " ", " a", "a ", 1, {}, [], "가".repeat(61),
    "😀".repeat(61), "a\nb", "a\rb", "a\tb", "a\u0000b", "a\u007fb", "a\u0085b", "a\u202eb",
    "a\u200bb", "a\u200eb", "a\u2028b", "a\u2029b", "a\ufeffb", ...invalidUnicode]) {
    assert.equal(validTeamAlias(value), false);
    if (value !== null) assert.equal(read(sample({ rows: [{ ...row, alias: value }] })), null);
  }
  assert.ok(read(sample({ rows: [{ ...row, alias: null }] })));
});

test("rejects snapshots that do not bind to the authenticated admin session", () => {
  for (const value of [sample({ organizationId: "org-2" }), sample({ principalId: "account-2" }),
    sample({ scopeRevision: "scope-rev-2" }), sample({ scopeRevision: "" })]) assert.equal(read(value), null);
  const changed: ManagementSession[] = [
    { ...session, organization: { ...session.organization, id: "org-2" } },
    { ...session, principal: { ...session.principal, id: "account-2" } },
    { ...session, principal: { ...session.principal, role: "viewer" } },
    { ...session, principal: { ...session.principal, role: "Admin" } },
    { ...session, permissions: { ...session.permissions, organization: false } },
    { ...session, scopeRevision: "scope-rev-2" },
  ];
  for (const current of changed) assert.equal(read(sample(), current), null);
  assert.equal(read(sample({ scopeRevision: "scope rev 2" }), { ...session, scopeRevision: "scope rev 2" }), null);
  assert.equal(read(sample({ organizationId: "org.2" }),
    { ...session, organization: { ...session.organization, id: "org.2" } }), null);
});

test("rejects missing and unknown fields at every level", () => {
  for (const key of Object.keys(sample())) {
    const value = sample();
    delete (value as Record<string, unknown>)[key];
    assert.equal(read(value), null);
  }
  for (const extra of ["token", "role", "deviceGrant", "teamGrant", "error", "secret"]) assert.equal(read(sample({ [extra]: "synthetic" })), null);
  for (const key of ["id", "label"]) {
    const current = { ...team };
    delete (current as Record<string, unknown>)[key];
    assert.equal(read(sample({ teams: [current], rows: [] })), null);
  }
  assert.equal(read(sample({ teams: [{ ...team, role: "admin" }], rows: [] })), null);
  for (const key of Object.keys(row)) {
    const current = { ...row };
    delete (current as Record<string, unknown>)[key];
    assert.equal(read(sample({ rows: [current] })), null);
  }
  for (const extra of ["role", "email", "device", "grant"]) assert.equal(read(sample({ rows: [{ ...row, [extra]: "x" }] })), null);
  for (const value of [null, undefined, [], "snapshot", {}, new Date(checkedAt)]) assert.equal(read(value), null);
});

test("validates identifiers, version, labels, and assignment relations", () => {
  for (const version of ["", "ver 1", "v.1", "v".repeat(129), "버전"]) assert.equal(read(sample({ version })), null);
  assert.ok(read(sample({ version: "v".repeat(128) })));
  for (const id of ["", "a".repeat(65), "team 1", "team/1", "team.1", "팀1", "team:1", "team\n"]) {
    assert.equal(read(sample({ teams: [{ ...team, id }], rows: [] })), null);
    assert.equal(read(sample({ rows: [{ ...row, id }] })), null);
    const orgSession = { ...session, organization: { ...session.organization, id } };
    assert.equal(read(sample({ organizationId: id }), orgSession), null);
    const principalSession = { ...session, principal: { ...session.principal, id } };
    assert.equal(read(sample({ principalId: id }), principalSession), null);
  }
  assert.equal(read(sample({ rows: [{ ...row, id: session.principal.id }] })), null);
  const badLabels = [null, undefined, "", " ", " x", "x ", "x".repeat(101), "가".repeat(101),
    "x\ny", "x\u0000y", "x\u007fy", "x\u0080y", "x\u202ey", "x\u200by", "x\ufeffy"];
  for (const label of [...badLabels, ...invalidUnicode, "😀".repeat(101)]) {
    assert.equal(read(sample({ rows: [{ ...unassigned, label }] })), null);
    assert.equal(read(sample({ teams: [{ ...team, label }], rows: [] })), null);
  }
  assert.ok(read(sample({ teams: [{ ...team, label: "가".repeat(100) }], rows: [] })));
  assert.ok(read(sample({ rows: [{ ...unassigned, label: "😀".repeat(100) }] })));

  assert.ok(read(sample({ rows: [unassigned] })));
  assert.equal(read(sample({ rows: [{ ...unassigned, eligibleTeamIds: [] }] })), null);
  assert.ok(read(sample({ teams: [], rows: [] })));
  assert.equal(read(sample({ teams: [], rows: [unassigned] })), null);
  assert.equal(read(sample({ teams: [], rows: [{ ...unassigned, eligibleTeamIds: [] }] })), null);
  assert.ok(read(sample({
    teams: [team, { id: "team-2", label: "Ops" }],
    rows: [{ ...row, teamId: "team-2", eligibleTeamIds: ["team-2", "team-1"] }],
  })));
  for (const current of [
    { ...row, teamId: "team-2" },
    { ...row, eligibleTeamIds: [] },
    { ...row, teamId: null, eligibleTeamIds: ["team-2"] },
    { ...row, eligibleTeamIds: ["team-1", "team-1"] },
    { ...row, eligibleTeamIds: "team-1" },
    { ...row, eligibleTeamIds: null },
    { ...row, eligibleTeamIds: [1] },
    { ...row, teamId: 1 },
    { ...row, teamId: undefined },
  ]) assert.equal(read(sample({ rows: [current] })), null);
  assert.equal(read(sample({
    teams: [team, { id: "team-2", label: "Ops" }],
    rows: [{ ...row, teamId: "team-2", eligibleTeamIds: ["team-1"] }],
  })), null);
});

test("enforces array limits, uniqueness, and exact array shape", () => {
  const teams = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `team-${i + 1}`, label: "Team" }));
  const rows = (count: number) => Array.from({ length: count }, (_, i) => ({ ...unassigned, id: `member-${i + 1}` }));
  assert.ok(read(sample({ teams: teams(100), rows: [] })));
  assert.equal(read(sample({ teams: teams(101), rows: [] })), null);
  assert.ok(read(sample({ rows: rows(200) })));
  assert.equal(read(sample({ rows: rows(201) })), null);
  assert.equal(read(sample({ teams: [team, { ...team }], rows: [] })), null);
  assert.equal(read(sample({ rows: [row, { ...row }] })), null);
  assert.equal(read(sample({ teams: [null], rows: [] })), null);
  assert.equal(read(sample({ rows: [null] })), null);
  assert.equal(read(sample({ teams: new Array(1), rows: [] })), null);
  const extra = [team] as unknown[] & { extra?: string };
  extra.extra = "x";
  assert.equal(read(sample({ teams: extra, rows: [] })), null);
  for (const field of ["teams", "rows"] as const)
    for (const value of [null, {}, "array"]) assert.equal(read(sample({ [field]: value })), null);
});

test("rejects expired, reversed, future, and malformed times", () => {
  for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, `${checkedAt}`]) {
    assert.equal(read(sample({ checkedAt: value })), null);
    assert.equal(read(sample({ directorySyncedAt: value })), null);
  }
  for (const at of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, `${now}`]) {
    assert.equal(read(sample(), session, at as number), null);
  }
  assert.equal(read(sample({ directorySyncedAt: checkedAt + 1 })), null);
  assert.equal(read(sample({ checkedAt: now + 1 })), null);
  assert.ok(read(sample({ checkedAt: now, directorySyncedAt: now })));
  assert.ok(read(sample({ checkedAt: now, directorySyncedAt: now - MAX_AGE })));
  assert.ok(read(sample({ checkedAt: now - MAX_AGE, directorySyncedAt: now - MAX_AGE })));
  assert.equal(read(sample({ checkedAt: now - MAX_AGE, directorySyncedAt: now - MAX_AGE - 1 })), null);
  assert.equal(read(sample({ checkedAt: now, directorySyncedAt: now - MAX_AGE - 1 })), null);
});

test("keeps assignment and edit permissions independent and strictly boolean", () => {
  for (const [canAssign, canEdit] of [[true, true], [true, false], [false, true], [false, false]]) {
    const result = read(sample({ canAssign, canEdit }));
    assert.ok(result);
    assert.equal(result.canAssign, canAssign);
    assert.equal(result.canEdit, canEdit);
  }
  for (const value of [0, 1, "true", null, undefined]) {
    assert.equal(read(sample({ canAssign: value })), null);
    assert.equal(read(sample({ canEdit: value })), null);
  }
});
