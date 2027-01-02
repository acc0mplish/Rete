import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RequestError } from '../server/http.mjs';
import { modules, resolveModulePolicy } from './modules.mjs';

const START = 1_800_000_000_000;
const ORG_A = Object.freeze({ id: 'org-a', label: 'Org A' });
const ORG_B = Object.freeze({ id: 'org-b', label: 'Org B' });
const ADMIN = Object.freeze({
  id: 'admin-a', label: 'Admin A', role: 'admin', issuer: 'issuer-a', subject: 'subject-admin-a',
});
const VIEWER = Object.freeze({
  id: 'viewer-a', label: 'Viewer A', role: 'viewer', issuer: 'issuer-a', subject: 'subject-viewer-a',
});
const OTHER_VIEWER = Object.freeze({
  id: 'viewer-b', label: 'Viewer B', role: 'viewer', issuer: 'issuer-a', subject: 'subject-viewer-b',
});

function actorKeyFor(member) {
  return createHash('sha256')
    .update(JSON.stringify([member.id, member.issuer, member.subject]))
    .digest('hex');
}

const ADMIN_KEY = actorKeyFor(ADMIN);
const VIEWER_KEY = actorKeyFor(VIEWER);
const OTHER_VIEWER_KEY = actorKeyFor(OTHER_VIEWER);

const AUDIT_SCHEMA = `
CREATE TABLE IF NOT EXISTS console_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org TEXT NOT NULL,
  actor TEXT NOT NULL,
  at INTEGER NOT NULL,
  event TEXT NOT NULL,
  target TEXT NOT NULL,
  summary TEXT NOT NULL
);
`;

const MANIFESTS_SOURCE = JSON.parse(readFileSync(
  new URL('../../../crates/rete-module/seeds/manifests.json', import.meta.url), 'utf8',
));
const RND_SOURCE = JSON.parse(readFileSync(
  new URL('../../../crates/rete-module/seeds/rnd-catalog.json', import.meta.url), 'utf8',
));
const MANIFESTS = Array.isArray(MANIFESTS_SOURCE.modules)
  ? MANIFESTS_SOURCE.modules
  : Object.entries(MANIFESTS_SOURCE.modules).map(([id, value]) => ({ id, ...value }));

function entitledOf(manifest) {
  const value = manifest.entitlement;
  return value !== null && value !== undefined && value !== false && value !== '';
}

function depsOf(manifest) {
  return (manifest.depends_on ?? [])
    .map(dep => (typeof dep === 'string' ? dep : dep?.module))
    .filter(Boolean);
}

const REQUIRED = new Set();
for (const manifest of MANIFESTS) {
  if (manifest.kind !== 'Optional') REQUIRED.add(manifest.id);
}
let expanded = true;
while (expanded) {
  expanded = false;
  for (const manifest of MANIFESTS) {
    if (!REQUIRED.has(manifest.id)) continue;
    for (const dep of depsOf(manifest)) {
      if (!REQUIRED.has(dep)) {
        REQUIRED.add(dep);
        expanded = true;
      }
    }
  }
}

function makeStore(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-console-modules-'));
  const filename = join(directory, 'console.sqlite');
  let current = null;
  const open = () => {
    const db = new DatabaseSync(filename);
    db.exec(AUDIT_SCHEMA);
    current = db;
    return db;
  };
  open();
  t.after(() => {
    try { current?.close(); } catch {}
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    filename,
    reopen() {
      try { current?.close(); } catch {}
      return open();
    },
    get db() {
      return current;
    },
  };
}

function ctxFor(options) {
  const {
    db,
    member,
    actorKey,
    org = ORG_A,
    members = [ADMIN, VIEWER, OTHER_VIEWER],
    auditLog = [],
    now = START,
    admin = member?.role === 'admin',
  } = options;
  const audit = (event, target, summary) => {
    auditLog.push({ event, target, summary });
    db.prepare(
      `INSERT INTO console_audit (org, actor, at, event, target, summary)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(org.id, actorKey, now, event, target, summary);
  };
  return {
    db,
    member,
    actorKey,
    session: { memberId: member?.id, token: 'session-token-secret' },
    registry: {},
    config: { organization: org, members },
    sessionRevision: 'revision-1',
    now,
    admin,
    audit,
    requireAdmin() {
      if (!admin) throw new RequestError(403, 'forbidden');
    },
  };
}

function throwsRequest(fn, status, code) {
  assert.throws(fn, error => {
    assert.ok(error instanceof RequestError, `expected RequestError, got ${error}`);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

function findEditableTarget(ctx) {
  const listed = modules(ctx, 'modules.list', {});
  const items = new Map(listed.items.map(item => [item.id, item]));
  const candidate = MANIFESTS.find(manifest => {
    if (manifest.kind !== 'Optional' || entitledOf(manifest) || REQUIRED.has(manifest.id)) {
      return false;
    }
    const item = items.get(manifest.id);
    if (!item || !item.enabled || !item.effective || item.enforced) return false;
    for (const other of MANIFESTS) {
      if (other.id === manifest.id) continue;
      if (depsOf(other).includes(manifest.id) && items.get(other.id)?.effective) return false;
    }
    return true;
  });
  assert.ok(candidate, 'expected an active editable optional module in real manifests');
  return { manifest: candidate, listed, items };
}

function itemOf(listing, id) {
  return listing.items.find(item => item.id === id);
}

function firstSupportedTarget(manifest) {
  const roles = Array.isArray(manifest.roles) ? manifest.roles : [];
  for (const role of roles) {
    const platforms = manifest.platforms?.[role.toLowerCase()];
    if (Array.isArray(platforms) && platforms.length > 0) {
      return { role, platform: platforms[0] };
    }
  }
  return null;
}

test('list is manifest-derived, deterministic and payload/action validated', t => {
  const store = makeStore(t);
  const ctx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY });
  const initial = modules(ctx, 'modules.list', {});
  assert.equal(initial.version, 1);
  assert.equal(initial.items.length, MANIFESTS.length);
  assert.deepEqual(initial.items.map(item => item.id), MANIFESTS.map(m => m.id));
  for (const item of initial.items) {
    assert.deepEqual(
      Object.keys(item).sort(),
      ['effective', 'enabled', 'enforced', 'id', 'personal', 'reason'],
    );
    assert.equal(typeof item.enabled, 'boolean');
    assert.equal(typeof item.enforced, 'boolean');
    assert.equal(item.personal, null);
    assert.equal(typeof item.effective, 'boolean');
    if (item.effective) assert.equal(item.reason, null);
    else assert.equal(typeof item.reason, 'string');
  }

  const resolution = resolveModulePolicy(ctx);
  assert.equal(resolution.policyRevision, 1);
  assert.equal(resolution.modules.length, MANIFESTS.length);
  for (const entry of resolution.modules) {
    const manifest = MANIFESTS.find(m => m.id === entry.id);
    assert.equal(entry.moduleVersion, String(manifest.version));
    assert.equal(typeof entry.effective, 'boolean');
    if (entry.effective) assert.equal(entry.reason, null);
  }
  assert.equal(JSON.stringify(initial).includes('session-token-secret'), false);
  assert.equal(JSON.stringify(resolution).includes('session-token-secret'), false);

  for (const payload of [null, [], 'modules', { extra: true }]) {
    throwsRequest(() => modules(ctx, 'modules.list', payload), 400, 'invalid-payload');
  }
  for (const payload of [
    null, {}, { version: 1, id: 'x', kind: 'enabled' },
    { version: 1, id: 'x', kind: 'enabled', value: true, extra: true },
    { version: '1', id: 'x', kind: 'enabled', value: true },
    { version: -1, id: 'x', kind: 'enabled', value: true },
    { version: 1.5, id: 'x', kind: 'enabled', value: true },
    { version: 1, id: '', kind: 'enabled', value: true },
    { version: 1, id: 42, kind: 'enabled', value: true },
    { version: 1, id: 'x', kind: 'other', value: true },
    { version: 1, id: 'x', kind: 'enabled', value: null },
    { version: 1, id: 'x', kind: 'enabled', value: 'yes' },
    { version: 1, id: 'x', kind: 'enforced', value: null },
    { version: 1, id: 'x', kind: 'personal', value: 'yes' },
  ]) {
    throwsRequest(() => modules(ctx, 'modules.change', payload), 400, 'invalid-payload');
  }
  for (const payload of [null, {}, { version: 1, extra: true }, { version: '1' }]) {
    throwsRequest(() => modules(ctx, 'modules.reset', payload), 400, 'invalid-payload');
  }
  throwsRequest(() => modules(ctx, 'modules.unknown', {}), 404, 'not-found');
  throwsRequest(
    () => modules(ctx, 'modules.change', {
      version: 1, id: 'no-such-module', kind: 'enabled', value: true,
    }),
    404, 'not-found',
  );

  const unauthenticated = ctxFor({ db: store.db, member: null, actorKey: ADMIN_KEY, admin: false });
  throwsRequest(() => modules(unauthenticated, 'modules.list', {}), 401, 'unauthenticated');
  const noActor = ctxFor({ db: store.db, member: VIEWER, actorKey: VIEWER_KEY });
  delete noActor.actorKey;
  throwsRequest(() => modules(noActor, 'modules.list', {}), 401, 'unauthenticated');
  const ghost = ctxFor({
    db: store.db,
    member: { id: 'gone', label: 'Gone', role: 'admin' },
    actorKey: actorKeyFor({ id: 'gone', issuer: 'issuer-a', subject: 'subject-gone' }),
  });
  throwsRequest(() => modules(ghost, 'modules.list', {}), 403, 'no-membership');
});

test('admin toggle enforces CAS, noneditable protections, persistence and audit', t => {
  const store = makeStore(t);
  const auditLog = [];
  const ctx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY, auditLog });
  const { manifest, listed } = findEditableTarget(ctx);
  const id = manifest.id;
  assert.equal(itemOf(listed, id).effective, true);

  const disabled = modules(ctx, 'modules.change', {
    version: listed.version, id, kind: 'enabled', value: false,
  });
  assert.equal(disabled.version, listed.version + 1);
  assert.equal(itemOf(disabled, id).enabled, false);
  assert.equal(itemOf(disabled, id).effective, false);
  assert.equal(itemOf(disabled, id).reason, 'disabled');
  assert.equal(auditLog.length, 1);
  assert.deepEqual(Object.keys(auditLog[0]).sort(), ['event', 'summary', 'target']);
  assert.equal(auditLog[0].event, 'modules.change');
  assert.equal(auditLog[0].target, id);
  for (const value of Object.values(auditLog[0])) assert.equal(typeof value, 'string');

  throwsRequest(
    () => modules(ctx, 'modules.change', {
      version: listed.version, id, kind: 'enabled', value: true,
    }),
    409, 'stale-revision',
  );
  assert.equal(auditLog.length, 1);

  const reopened = store.reopen();
  const reopenedCtx = ctxFor({
    db: reopened, member: ADMIN, actorKey: ADMIN_KEY, auditLog,
  });
  const persisted = modules(reopenedCtx, 'modules.list', {});
  assert.equal(persisted.version, disabled.version);
  assert.equal(itemOf(persisted, id).effective, false);
  assert.equal(itemOf(persisted, id).reason, 'disabled');

  const reenabled = modules(reopenedCtx, 'modules.change', {
    version: persisted.version, id, kind: 'enabled', value: true,
  });
  assert.equal(reenabled.version, persisted.version + 1);
  assert.equal(itemOf(reenabled, id).effective, true);
  assert.equal(itemOf(reenabled, id).reason, null);

  const nonOptional = MANIFESTS.find(m => m.kind !== 'Optional');
  assert.ok(nonOptional);
  throwsRequest(
    () => modules(reopenedCtx, 'modules.change', {
      version: reenabled.version, id: nonOptional.id, kind: 'enabled', value: false,
    }),
    409, 'module-locked',
  );
  const entitledOptional = MANIFESTS.find(m => m.kind === 'Optional' && entitledOf(m));
  if (entitledOptional) {
    throwsRequest(
      () => modules(reopenedCtx, 'modules.change', {
        version: reenabled.version, id: entitledOptional.id, kind: 'enabled', value: true,
      }),
      409, 'module-locked',
    );
  }
  const requiredOptional = MANIFESTS.find(
    m => m.kind === 'Optional' && REQUIRED.has(m.id) && !entitledOf(m),
  );
  if (requiredOptional) {
    throwsRequest(
      () => modules(reopenedCtx, 'modules.change', {
        version: reenabled.version, id: requiredOptional.id, kind: 'enabled', value: false,
      }),
      409, 'module-required',
    );
  }

  const viewerCtx = ctxFor({ db: reopened, member: VIEWER, actorKey: VIEWER_KEY });
  throwsRequest(
    () => modules(viewerCtx, 'modules.change', {
      version: reenabled.version, id, kind: 'enabled', value: false,
    }),
    403, 'forbidden',
  );
  throwsRequest(
    () => modules(viewerCtx, 'modules.change', {
      version: reenabled.version, id, kind: 'enforced', value: true,
    }),
    403, 'forbidden',
  );
  assert.equal(modules(reopenedCtx, 'modules.list', {}).version, reenabled.version);

  const rows = store.db.prepare(
    'SELECT organization_id, overrides, revision FROM console_module_policy',
  ).all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].organization_id, 'org-a');
  assert.equal(rows[0].revision, reenabled.version);
  assert.equal(JSON.stringify(rows[0]).includes('session-token-secret'), false);
});

test('personal overrides are per actor, denied when disabled or enforced, and persist', t => {
  const store = makeStore(t);
  const admin = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY });
  const viewer = ctxFor({ db: store.db, member: VIEWER, actorKey: VIEWER_KEY });
  const other = ctxFor({ db: store.db, member: OTHER_VIEWER, actorKey: OTHER_VIEWER_KEY });
  const { manifest, listed } = findEditableTarget(admin);
  const id = manifest.id;

  const personalOff = modules(viewer, 'modules.change', {
    version: listed.version, id, kind: 'personal', value: false,
  });
  assert.equal(personalOff.version, listed.version + 1);
  assert.equal(itemOf(personalOff, id).personal, false);
  assert.equal(itemOf(personalOff, id).effective, false);
  assert.equal(itemOf(personalOff, id).reason, 'personal-disabled');

  const adminAfter = modules(admin, 'modules.list', {});
  assert.equal(adminAfter.version, personalOff.version);
  assert.equal(itemOf(adminAfter, id).personal, null);
  assert.equal(itemOf(adminAfter, id).effective, true);
  assert.equal(itemOf(modules(other, 'modules.list', {}), id).effective, true);

  const resolution = resolveModulePolicy(viewer);
  assert.equal(resolution.policyRevision, personalOff.version);
  const resolvedItem = resolution.modules.find(entry => entry.id === id);
  assert.equal(resolvedItem.effective, false);
  assert.equal(resolvedItem.reason, 'personal-disabled');

  const rows = store.db.prepare(
    `SELECT organization_id, actor_key, module_id, personal FROM console_module_personal`,
  ).all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actor_key, VIEWER_KEY);
  assert.equal('member_id' in rows[0], false);

  const reopened = store.reopen();
  const viewerReopened = ctxFor({
    db: reopened, member: VIEWER, actorKey: VIEWER_KEY,
  });
  const adminReopened = ctxFor({
    db: reopened, member: ADMIN, actorKey: ADMIN_KEY,
  });
  const otherReopened = ctxFor({
    db: reopened, member: OTHER_VIEWER, actorKey: OTHER_VIEWER_KEY,
  });
  const viewerBeforeEnforce = modules(viewerReopened, 'modules.list', {});
  assert.equal(itemOf(viewerBeforeEnforce, id).effective, false);
  assert.equal(itemOf(viewerBeforeEnforce, id).reason, 'personal-disabled');
  assert.equal(itemOf(modules(adminReopened, 'modules.list', {}), id).effective, true);
  assert.equal(itemOf(modules(otherReopened, 'modules.list', {}), id).effective, true);

  const enforced = modules(adminReopened, 'modules.change', {
    version: personalOff.version, id, kind: 'enforced', value: true,
  });
  assert.equal(enforced.version, personalOff.version + 1);
  assert.equal(itemOf(enforced, id).enforced, true);
  assert.equal(itemOf(enforced, id).personal, null);
  assert.equal(itemOf(enforced, id).effective, true);
  assert.equal(itemOf(enforced, id).reason, null);

  // Organization enforcement ignores but preserves the viewer's personal
  // override so it can be restored when enforcement is released.
  const preservedRows = reopened.prepare(
    `SELECT organization_id, actor_key, module_id, personal
     FROM console_module_personal WHERE organization_id = ?`,
  ).all('org-a');
  assert.equal(preservedRows.length, 1);
  assert.equal(preservedRows[0].organization_id, 'org-a');
  assert.equal(preservedRows[0].actor_key, VIEWER_KEY);
  assert.equal(preservedRows[0].module_id, id);
  assert.equal(preservedRows[0].personal, 0);

  const viewerEnforced = modules(viewerReopened, 'modules.list', {});
  assert.equal(viewerEnforced.version, enforced.version);
  assert.equal(itemOf(viewerEnforced, id).enforced, true);
  assert.equal(itemOf(viewerEnforced, id).effective, true);
  assert.equal(itemOf(viewerEnforced, id).reason, null);
  assert.equal(itemOf(modules(adminReopened, 'modules.list', {}), id).effective, true);
  const otherEnforced = modules(otherReopened, 'modules.list', {});
  assert.equal(itemOf(otherEnforced, id).personal, null);
  assert.equal(itemOf(otherEnforced, id).effective, true);
  assert.equal(itemOf(otherEnforced, id).reason, null);

  throwsRequest(
    () => modules(viewerReopened, 'modules.change', {
      version: enforced.version, id, kind: 'personal', value: false,
    }),
    409, 'personal-not-allowed',
  );
  throwsRequest(
    () => modules(viewerReopened, 'modules.change', {
      version: enforced.version, id, kind: 'personal', value: null,
    }),
    409, 'personal-not-allowed',
  );
  assert.equal(modules(viewerReopened, 'modules.list', {}).version, enforced.version);
  assert.equal(
    reopened.prepare(
      'SELECT COUNT(*) AS count FROM console_module_personal WHERE organization_id = ?',
    ).get('org-a').count,
    1,
  );

  const unenforced = modules(adminReopened, 'modules.change', {
    version: enforced.version, id, kind: 'enforced', value: false,
  });
  assert.equal(unenforced.version, enforced.version + 1);
  assert.equal(itemOf(unenforced, id).enforced, false);
  assert.equal(itemOf(unenforced, id).effective, true);
  assert.equal(itemOf(unenforced, id).reason, null);

  // The exact same viewer returns to the preserved personal override without
  // any no-op personal write to bump the revision.
  const viewerReleased = modules(viewerReopened, 'modules.list', {});
  assert.equal(viewerReleased.version, unenforced.version);
  assert.equal(itemOf(viewerReleased, id).personal, false);
  assert.equal(itemOf(viewerReleased, id).effective, false);
  assert.equal(itemOf(viewerReleased, id).reason, 'personal-disabled');
  const releasedResolution = resolveModulePolicy(viewerReopened);
  const releasedEntry = releasedResolution.modules.find(entry => entry.id === id);
  assert.equal(releasedEntry.effective, false);
  assert.equal(releasedEntry.reason, 'personal-disabled');
  assert.equal(itemOf(modules(adminReopened, 'modules.list', {}), id).effective, true);
  const otherReleased = modules(otherReopened, 'modules.list', {});
  assert.equal(itemOf(otherReleased, id).personal, null);
  assert.equal(itemOf(otherReleased, id).effective, true);
  assert.equal(itemOf(otherReleased, id).reason, null);

  const reopenedAgain = store.reopen();
  const viewerAgain = ctxFor({
    db: reopenedAgain, member: VIEWER, actorKey: VIEWER_KEY,
  });
  const adminAgain = ctxFor({
    db: reopenedAgain, member: ADMIN, actorKey: ADMIN_KEY,
  });
  const otherAgain = ctxFor({
    db: reopenedAgain, member: OTHER_VIEWER, actorKey: OTHER_VIEWER_KEY,
  });
  const viewerPersisted = modules(viewerAgain, 'modules.list', {});
  assert.equal(viewerPersisted.version, unenforced.version);
  assert.equal(itemOf(viewerPersisted, id).personal, false);
  assert.equal(itemOf(viewerPersisted, id).effective, false);
  assert.equal(itemOf(viewerPersisted, id).reason, 'personal-disabled');
  const persistedResolution = resolveModulePolicy(viewerAgain);
  const persistedEntry = persistedResolution.modules.find(entry => entry.id === id);
  assert.equal(persistedEntry.effective, false);
  assert.equal(persistedEntry.reason, 'personal-disabled');
  assert.equal(itemOf(modules(adminAgain, 'modules.list', {}), id).personal, null);
  assert.equal(itemOf(modules(adminAgain, 'modules.list', {}), id).effective, true);
  const otherPersisted = modules(otherAgain, 'modules.list', {});
  assert.equal(itemOf(otherPersisted, id).personal, null);
  assert.equal(itemOf(otherPersisted, id).effective, true);
  assert.equal(
    reopenedAgain.prepare(
      'SELECT COUNT(*) AS count FROM console_module_personal WHERE organization_id = ?',
    ).get('org-a').count,
    1,
  );

  const cleared = modules(viewerAgain, 'modules.change', {
    version: unenforced.version, id, kind: 'personal', value: null,
  });
  assert.equal(cleared.version, unenforced.version + 1);
  assert.equal(itemOf(cleared, id).personal, null);
  assert.equal(itemOf(cleared, id).effective, true);
  assert.equal(itemOf(cleared, id).reason, null);
  assert.equal(
    reopenedAgain.prepare(
      'SELECT COUNT(*) AS count FROM console_module_personal WHERE organization_id = ?',
    ).get('org-a').count,
    0,
  );

  const personalOffAgain = modules(viewerAgain, 'modules.change', {
    version: cleared.version, id, kind: 'personal', value: false,
  });
  assert.equal(personalOffAgain.version, cleared.version + 1);
  assert.equal(itemOf(personalOffAgain, id).personal, false);
  assert.equal(itemOf(personalOffAgain, id).effective, false);
  assert.equal(itemOf(personalOffAgain, id).reason, 'personal-disabled');

  const adminDisabled = modules(adminAgain, 'modules.change', {
    version: personalOffAgain.version, id, kind: 'enabled', value: false,
  });
  assert.equal(adminDisabled.version, personalOffAgain.version + 1);
  assert.equal(itemOf(adminDisabled, id).enabled, false);
  assert.equal(itemOf(adminDisabled, id).effective, false);
  assert.equal(itemOf(adminDisabled, id).reason, 'disabled');
  assert.equal(
    reopenedAgain.prepare(
      'SELECT COUNT(*) AS count FROM console_module_personal WHERE organization_id = ?',
    ).get('org-a').count,
    0,
  );
  throwsRequest(
    () => modules(viewerAgain, 'modules.change', {
      version: adminDisabled.version, id, kind: 'personal', value: true,
    }),
    409, 'personal-not-allowed',
  );
  const disabledAgain = modules(adminAgain, 'modules.change', {
    version: adminDisabled.version, id, kind: 'enabled', value: false,
  });
  assert.equal(disabledAgain.version, adminDisabled.version + 1);
  assert.equal(itemOf(disabledAgain, id).enabled, false);
  assert.equal(itemOf(disabledAgain, id).effective, false);
  const reenabled = modules(adminAgain, 'modules.change', {
    version: disabledAgain.version, id, kind: 'enabled', value: true,
  });
  assert.equal(reenabled.version, disabledAgain.version + 1);
  assert.equal(itemOf(reenabled, id).enabled, true);
  assert.equal(itemOf(reenabled, id).personal, null);
  assert.equal(itemOf(reenabled, id).effective, true);
  assert.equal(itemOf(reenabled, id).reason, null);
  const viewerAfterDisable = modules(viewerAgain, 'modules.list', {});
  assert.equal(itemOf(viewerAfterDisable, id).personal, null);
  assert.equal(itemOf(viewerAfterDisable, id).effective, true);
  assert.equal(itemOf(viewerAfterDisable, id).reason, null);
  assert.equal(
    reopenedAgain.prepare(
      'SELECT COUNT(*) AS count FROM console_module_personal WHERE organization_id = ?',
    ).get('org-a').count,
    0,
  );
});

test('reset is admin-only, CAS-guarded, audited and clears overrides per organization', t => {
  const store = makeStore(t);
  const auditLog = [];
  const admin = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY, auditLog });
  const viewer = ctxFor({ db: store.db, member: VIEWER, actorKey: VIEWER_KEY });
  const otherOrgAdmin = ctxFor({
    db: store.db, member: ADMIN, actorKey: ADMIN_KEY, org: ORG_B, auditLog,
  });
  const { manifest, listed } = findEditableTarget(admin);
  const id = manifest.id;

  const otherOrgChange = modules(otherOrgAdmin, 'modules.change', {
    version: 1, id, kind: 'enabled', value: false,
  });
  assert.equal(otherOrgChange.version, 2);
  assert.equal(itemOf(otherOrgChange, id).enabled, false);

  const personal = modules(viewer, 'modules.change', {
    version: 1, id, kind: 'personal', value: false,
  });
  assert.equal(personal.version, 2);
  assert.equal(itemOf(personal, id).effective, false);

  throwsRequest(
    () => modules(viewer, 'modules.reset', { version: personal.version }),
    403, 'forbidden',
  );
  throwsRequest(
    () => modules(admin, 'modules.reset', { version: listed.version }),
    409, 'stale-revision',
  );

  const adminReset = modules(admin, 'modules.reset', { version: personal.version });
  assert.equal(adminReset.version, personal.version + 1);
  assert.equal(itemOf(adminReset, id).effective, true);
  assert.equal(itemOf(adminReset, id).personal, null);
  assert.equal(itemOf(adminReset, id).reason, null);
  assert.equal(
    store.db.prepare(
      'SELECT COUNT(*) AS count FROM console_module_personal WHERE organization_id = ?',
    ).get('org-a').count,
    0,
  );
  assert.deepEqual(auditLog.at(-1), {
    event: 'modules.reset',
    target: 'console-modules',
    summary: 'Module policy reset',
  });
  for (const entry of auditLog) {
    for (const value of Object.values(entry)) assert.equal(typeof value, 'string');
  }

  const orgBList = modules(otherOrgAdmin, 'modules.list', {});
  assert.equal(orgBList.version, 2);
  assert.equal(itemOf(orgBList, id).enabled, false);

  const disabled = modules(admin, 'modules.change', {
    version: adminReset.version, id, kind: 'enabled', value: false,
  });
  assert.equal(itemOf(disabled, id).effective, false);
  const resetAgain = modules(admin, 'modules.reset', { version: disabled.version });
  assert.equal(resetAgain.version, disabled.version + 1);
  assert.equal(itemOf(resetAgain, id).effective, true);
});

test('list returns validated rnd catalogue metadata without inferred stages', t => {
  const store = makeStore(t);
  const ctx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY });
  const listed = modules(ctx, 'modules.list', {});
  assert.deepEqual(listed.rnd, RND_SOURCE.entries);
  assert.ok(listed.rnd.length > 0);
  for (const entry of listed.rnd) {
    assert.deepEqual(Object.keys(entry).sort(), ['github', 'module', 'status']);
    assert.ok(Number.isSafeInteger(entry.github) && entry.github > 0);
    assert.equal(typeof entry.module, 'string');
    assert.ok(entry.module.length > 0);
    assert.ok(['existing-parent', 'ux-candidate', 'proposed'].includes(entry.status));
  }
  const proposed = listed.rnd.find(entry => entry.status === 'proposed');
  assert.ok(proposed);
  assert.equal('enabled' in proposed, false);
  assert.equal('installed' in proposed, false);
  assert.equal('stage' in proposed, false);
  for (const item of listed.items) {
    assert.deepEqual(
      Object.keys(item).sort(),
      ['effective', 'enabled', 'enforced', 'id', 'personal', 'reason'],
    );
    assert.equal('runtimeAvailable' in item, false);
  }
});

test('change and reset return the full validated rnd catalogue and guard stale revisions', t => {
  const store = makeStore(t);
  const auditLog = [];
  const admin = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY, auditLog });
  const { manifest, listed } = findEditableTarget(admin);
  const id = manifest.id;
  assert.deepEqual(listed.rnd, RND_SOURCE.entries);
  assert.ok(listed.rnd.length > 0);

  const changed = modules(admin, 'modules.change', {
    version: listed.version, id, kind: 'enabled', value: false,
  });
  assert.equal(changed.version, listed.version + 1);
  assert.equal(itemOf(changed, id).enabled, false);
  assert.equal(itemOf(changed, id).effective, false);
  assert.deepEqual(changed.rnd, listed.rnd);
  assert.deepEqual(changed.rnd, RND_SOURCE.entries);
  for (const entry of changed.rnd) {
    assert.deepEqual(Object.keys(entry).sort(), ['github', 'module', 'status']);
  }
  assert.equal(JSON.stringify(changed).includes('session-token-secret'), false);
  assert.equal(auditLog.length, 1);

  throwsRequest(
    () => modules(admin, 'modules.change', {
      version: listed.version, id, kind: 'enabled', value: true,
    }),
    409, 'stale-revision',
  );
  throwsRequest(
    () => modules(admin, 'modules.reset', { version: listed.version }),
    409, 'stale-revision',
  );
  assert.equal(auditLog.length, 1);

  const reset = modules(admin, 'modules.reset', { version: changed.version });
  assert.equal(reset.version, changed.version + 1);
  assert.equal(itemOf(reset, id).enabled, true);
  assert.equal(itemOf(reset, id).effective, true);
  assert.equal(itemOf(reset, id).reason, null);
  assert.deepEqual(reset.rnd, listed.rnd);
  assert.deepEqual(reset.rnd, RND_SOURCE.entries);
  for (const entry of reset.rnd) {
    assert.deepEqual(Object.keys(entry).sort(), ['github', 'module', 'status']);
    assert.ok(Number.isSafeInteger(entry.github) && entry.github > 0);
    assert.equal(typeof entry.module, 'string');
    assert.ok(entry.module.length > 0);
    assert.ok(['existing-parent', 'ux-candidate', 'proposed'].includes(entry.status));
  }
  assert.equal(JSON.stringify(reset).includes('session-token-secret'), false);
  assert.equal(auditLog.length, 2);

  throwsRequest(
    () => modules(admin, 'modules.change', {
      version: changed.version, id, kind: 'enabled', value: false,
    }),
    409, 'stale-revision',
  );
  throwsRequest(
    () => modules(admin, 'modules.reset', { version: changed.version }),
    409, 'stale-revision',
  );
  assert.equal(auditLog.length, 2);

  const listedAgain = modules(admin, 'modules.list', {});
  assert.equal(listedAgain.version, reset.version);
  assert.deepEqual(listedAgain.rnd, reset.rnd);
});

test('runtime availability is unknown without verified target evidence', t => {
  const store = makeStore(t);
  const ctx = ctxFor({ db: store.db, member: VIEWER, actorKey: VIEWER_KEY });
  for (const target of [
    undefined, null, {}, { platform: 'Linux', role: 'Host' },
    { platform: 'Linux', role: 'Host', available: 'core.proto' },
    { platform: '', role: 'Host', available: [] },
    { platform: 'Linux', role: 'Host', available: [42] },
  ]) {
    const resolution = resolveModulePolicy(ctx, target);
    assert.equal(resolution.modules.length, MANIFESTS.length);
    for (const entry of resolution.modules) {
      assert.equal(typeof entry.effective, 'boolean');
      assert.equal(entry.runtimeAvailable, null);
      assert.equal(entry.runtimeReason, 'target-unverified');
      assert.equal(entry.effective, entry.reason === null);
    }
  }
});

test('runtime availability intersects platform, role, installed ids, deps and policy', t => {
  const store = makeStore(t);
  const admin = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY });
  const base = resolveModulePolicy(admin);
  const effectiveIds = new Set(
    base.modules.filter(entry => entry.effective).map(entry => entry.id),
  );
  const allIds = MANIFESTS.map(manifest => manifest.id);

  // A genuinely platform/role-specific effective module from the real manifests.
  const ALL_ROLES = ['Host', 'Controller', 'Relay', 'Agent', 'Local', 'Server'];
  const ALL_PLATFORMS = ['Windows', 'Macos', 'Linux', 'Android', 'Ios', 'Web', 'Server'];
  const specific = MANIFESTS.find(manifest => {
    if (!effectiveIds.has(manifest.id)) return false;
    const roles = Array.isArray(manifest.roles) ? manifest.roles : [];
    if (roles.length === 0 || !ALL_ROLES.some(role => !roles.includes(role))) return false;
    const platforms = manifest.platforms && typeof manifest.platforms === 'object'
      ? manifest.platforms
      : {};
    return roles.some(role => {
      const supported = platforms[role.toLowerCase()];
      return Array.isArray(supported) && supported.length > 0 &&
        ALL_PLATFORMS.some(platform => !supported.includes(platform));
    });
  });
  assert.ok(specific, 'expected an effective platform/role-specific module');

  const missingRole = ALL_ROLES.find(role => !specific.roles.includes(role));
  assert.ok(missingRole);
  const roleResult = resolveModulePolicy(ctxFor({
    db: store.db, member: VIEWER, actorKey: VIEWER_KEY,
  }), { platform: 'Linux', role: missingRole, available: allIds });
  const roleEntry = roleResult.modules.find(entry => entry.id === specific.id);
  assert.equal(roleEntry.effective, true);
  assert.equal(roleEntry.runtimeAvailable, false);
  assert.equal(roleEntry.runtimeReason, 'role-unsupported');

  let mismatchRole = null;
  let mismatchPlatform = null;
  for (const role of specific.roles) {
    const supported = specific.platforms[role.toLowerCase()];
    if (!Array.isArray(supported) || supported.length === 0) continue;
    const unsupported = ALL_PLATFORMS.find(platform => !supported.includes(platform));
    if (unsupported) {
      mismatchRole = role;
      mismatchPlatform = unsupported;
      break;
    }
  }
  assert.ok(mismatchRole && mismatchPlatform);
  const platformResult = resolveModulePolicy(ctxFor({
    db: store.db, member: VIEWER, actorKey: VIEWER_KEY,
  }), { platform: mismatchPlatform, role: mismatchRole, available: allIds });
  const platformEntry = platformResult.modules.find(entry => entry.id === specific.id);
  assert.equal(platformEntry.effective, true);
  assert.equal(platformEntry.runtimeAvailable, false);
  assert.equal(platformEntry.runtimeReason, 'platform-unsupported');

  const viewer = ctxFor({ db: store.db, member: VIEWER, actorKey: VIEWER_KEY });
  const installed = resolveModulePolicy(viewer, {
    platform: 'Linux', role: 'Controller', available: ['core.proto'],
  });
  const coreEntry = installed.modules.find(entry => entry.id === 'core.proto');
  assert.equal(coreEntry.effective, true);
  assert.equal(coreEntry.runtimeAvailable, true);
  assert.equal(coreEntry.runtimeReason, null);
  assert.ok(installed.modules.every(entry =>
    entry.id === 'core.proto' ? entry.runtimeAvailable === true : entry.runtimeAvailable === false,
  ));

  const absent = resolveModulePolicy(viewer, {
    platform: 'Linux', role: 'Controller', available: [],
  });
  const absentEntry = absent.modules.find(entry => entry.id === 'core.proto');
  assert.equal(absentEntry.runtimeAvailable, false);
  assert.equal(absentEntry.runtimeReason, 'not-available');
  assert.ok(absent.modules.every(entry => entry.runtimeAvailable === false));

  const dependent = MANIFESTS.find(manifest =>
    effectiveIds.has(manifest.id) &&
    Array.isArray(manifest.depends_on) && manifest.depends_on.length > 0 &&
    firstSupportedTarget(manifest));
  assert.ok(dependent, 'expected an effective module with dependencies');
  const target = firstSupportedTarget(dependent);
  const dependency = dependent.depends_on[0];
  const dependencyId = typeof dependency === 'string' ? dependency : dependency?.module;
  assert.ok(MANIFESTS.some(manifest => manifest.id === dependencyId));
  const depResult = resolveModulePolicy(viewer, {
    platform: target.platform,
    role: target.role,
    available: allIds.filter(id => id !== dependencyId),
  });
  const depEntry = depResult.modules.find(entry => entry.id === dependent.id);
  assert.equal(depEntry.effective, true);
  assert.equal(depEntry.runtimeAvailable, false);
  assert.equal(depEntry.runtimeReason, 'dependency-unavailable');

  const { manifest: editable, listed } = findEditableTarget(admin);
  const editableTarget = firstSupportedTarget(editable);
  assert.ok(editableTarget);
  const disabled = modules(admin, 'modules.change', {
    version: listed.version, id: editable.id, kind: 'enabled', value: false,
  });
  assert.equal(itemOf(disabled, editable.id).reason, 'disabled');
  const disabledResult = resolveModulePolicy(admin, {
    platform: editableTarget.platform,
    role: editableTarget.role,
    available: allIds,
  });
  const disabledEntry = disabledResult.modules.find(entry => entry.id === editable.id);
  assert.equal(disabledEntry.effective, false);
  assert.equal(disabledEntry.runtimeAvailable, false);
  assert.equal(disabledEntry.runtimeReason, 'disabled');
});

test('modules run inside the caller transaction without beginning their own', t => {
  const store = makeStore(t);
  const ctx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY });
  const { manifest, listed } = findEditableTarget(ctx);
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const changed = modules(ctx, 'modules.change', {
      version: listed.version, id: manifest.id, kind: 'enabled', value: false,
    });
    assert.equal(changed.version, listed.version + 1);
    assert.equal(itemOf(changed, manifest.id).effective, false);
  } finally {
    store.db.exec('ROLLBACK');
  }
  const after = modules(ctx, 'modules.list', {});
  assert.equal(after.version, 1);
  assert.equal(itemOf(after, manifest.id).effective, true);
  assert.equal(
    store.db.prepare('SELECT COUNT(*) AS count FROM console_audit').get().count,
    0,
  );
});
