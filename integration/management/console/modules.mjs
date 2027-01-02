// Console module policy domain. Resolves organization/actor module policy
// against the authoritative module manifests without ever modifying host or
// runtime capabilities. Runs inside the caller's transaction.

import { readFileSync } from 'node:fs';
import { RequestError } from '../server/http.mjs';

const MANIFESTS_URL = new URL(
  '../../../crates/rete-module/seeds/manifests.json',
  import.meta.url,
);
const RND_CATALOG_URL = new URL(
  '../../../crates/rete-module/seeds/rnd-catalog.json',
  import.meta.url,
);
const MANIFEST_KINDS = new Set(['Optional', 'Core', 'Shared', 'Server', 'Platform']);
const CHANGE_KINDS = new Set(['enabled', 'enforced', 'personal']);
const RND_STATUSES = new Set(['existing-parent', 'ux-candidate', 'proposed']);
const RND_KEYS = ['github', 'module', 'status'];

const POLICY_TABLE = 'console_module_policy';
const PERSONAL_TABLE = 'console_module_personal';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ${POLICY_TABLE} (
  organization_id TEXT PRIMARY KEY,
  overrides TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ${PERSONAL_TABLE} (
  organization_id TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  module_id TEXT NOT NULL,
  personal INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, actor_key, module_id)
);
`;

function invalid() {
  return new RequestError(400, 'invalid-payload');
}

function unavailable() {
  return new RequestError(503, 'unavailable');
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactKeys(value, keys) {
  if (!isPlainObject(value)) return false;
  const actual = Object.keys(value);
  if (actual.length !== keys.length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) return false;
  }
  return true;
}

function validRevision(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validModuleId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function timestamp(ctx) {
  return Number.isSafeInteger(ctx.now) && ctx.now >= 0 ? ctx.now : Date.now();
}

function matchConfiguredMember(entries, member) {
  let best = null;
  let bestScore = -1;
  for (const entry of entries) {
    if (!entry || entry.id !== member.id) continue;
    if (entry.issuer !== undefined && member.issuer !== undefined &&
        entry.issuer !== member.issuer) {
      continue;
    }
    if (entry.subject !== undefined && member.subject !== undefined &&
        entry.subject !== member.subject) {
      continue;
    }
    const score = (entry.issuer !== undefined ? 1 : 0) + (entry.subject !== undefined ? 1 : 0);
    if (score > bestScore) {
      best = entry;
      bestScore = score;
    }
  }
  return best;
}

function actorOf(ctx) {
  const member = ctx?.member;
  if (!member || typeof member !== 'object' || typeof member.id !== 'string' ||
      member.id.length === 0 || member.id.length > 256) {
    throw new RequestError(401, 'unauthenticated');
  }
  const actorKey = ctx?.actorKey;
  if (typeof actorKey !== 'string' || actorKey.length === 0 || actorKey.length > 256) {
    throw new RequestError(401, 'unauthenticated');
  }
  const organization = ctx?.config?.organization;
  if (!organization || typeof organization !== 'object' ||
      typeof organization.id !== 'string' || organization.id.length === 0 ||
      organization.id.length > 256) {
    throw unavailable();
  }
  let configured = null;
  if (Array.isArray(ctx.config.members)) {
    configured = matchConfiguredMember(ctx.config.members, member);
    if (!configured) throw new RequestError(403, 'no-membership');
    if (configured.role !== 'admin' && configured.role !== 'viewer') {
      throw new RequestError(403, 'no-membership');
    }
  }
  const admin = configured
    ? configured.role === 'admin' && ctx.admin !== false
    : ctx.admin === true;
  return { actorKey, organizationId: organization.id, admin };
}

function assertAdmin(ctx, actor) {
  if (typeof ctx.requireAdmin === 'function') ctx.requireAdmin();
  if (!actor.admin) throw new RequestError(403, 'forbidden');
}

function loadManifests() {
  let raw;
  try {
    raw = readFileSync(MANIFESTS_URL, 'utf8');
  } catch {
    throw unavailable();
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw unavailable();
  }
  if (!isPlainObject(parsed)) throw unavailable();
  let entries;
  if (Array.isArray(parsed.modules)) {
    entries = parsed.modules;
  } else if (isPlainObject(parsed.modules)) {
    entries = Object.entries(parsed.modules).map(([id, value]) => {
      if (!isPlainObject(value)) throw unavailable();
      return { id: value.id ?? id, ...value };
    });
  } else {
    throw unavailable();
  }
  const list = [];
  const byId = new Map();
  for (const rawEntry of entries) {
    if (!isPlainObject(rawEntry)) throw unavailable();
    const id = rawEntry.id;
    if (!validModuleId(id) || byId.has(id)) throw unavailable();
    const kind = rawEntry.kind;
    if (!MANIFEST_KINDS.has(kind)) throw unavailable();
    if (typeof rawEntry.default_enabled !== 'boolean') throw unavailable();
    const rawVersion = rawEntry.version;
    if (!((typeof rawVersion === 'string' && rawVersion.length > 0) ||
          (typeof rawVersion === 'number' && Number.isFinite(rawVersion)))) {
      throw unavailable();
    }
    const entitlement = rawEntry.entitlement;
    const entitled = entitlement !== null && entitlement !== undefined &&
      entitlement !== false && entitlement !== '';
    const dependsRaw = rawEntry.depends_on ?? [];
    if (!Array.isArray(dependsRaw)) throw unavailable();
    const depends = [];
    for (const dependency of dependsRaw) {
      const depId = isPlainObject(dependency)
        ? dependency.module
        : (typeof dependency === 'string' ? dependency : null);
      if (!validModuleId(depId)) throw unavailable();
      if (depId !== id && !depends.includes(depId)) depends.push(depId);
    }
    const conflictsRaw = rawEntry.conflicts_with ?? [];
    if (!Array.isArray(conflictsRaw)) throw unavailable();
    const conflicts = [];
    for (const conflict of conflictsRaw) {
      if (!validModuleId(conflict)) throw unavailable();
      if (conflict !== id && !conflicts.includes(conflict)) conflicts.push(conflict);
    }
    const roles = new Set();
    if (rawEntry.roles !== undefined) {
      if (!Array.isArray(rawEntry.roles)) throw unavailable();
      for (const role of rawEntry.roles) {
        if (typeof role !== 'string' || role.length === 0) throw unavailable();
        roles.add(role.toLowerCase());
      }
    }
    const platforms = new Map();
    if (rawEntry.platforms !== undefined) {
      if (!isPlainObject(rawEntry.platforms)) throw unavailable();
      for (const [roleKey, supported] of Object.entries(rawEntry.platforms)) {
        if (roleKey.length === 0 || !Array.isArray(supported)) throw unavailable();
        const set = new Set();
        for (const platform of supported) {
          if (typeof platform !== 'string' || platform.length === 0) throw unavailable();
          set.add(platform.toLowerCase());
        }
        platforms.set(roleKey.toLowerCase(), set);
      }
    }
    const manifest = {
      id,
      kind,
      version: String(rawVersion),
      entitled,
      defaultEnabled: rawEntry.default_enabled,
      depends,
      conflicts,
      roles,
      platforms,
      order: list.length,
    };
    list.push(manifest);
    byId.set(id, manifest);
  }
  if (list.length === 0) throw unavailable();

  // Non-optional modules and every dependency they require are protected.
  const required = new Set();
  for (const manifest of list) {
    if (manifest.kind !== 'Optional') required.add(manifest.id);
  }
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const manifest of list) {
      if (!required.has(manifest.id)) continue;
      for (const dependency of manifest.depends) {
        if (!required.has(dependency)) {
          required.add(dependency);
          expanded = true;
        }
      }
    }
  }
  return { list, byId, required };
}

function loadRndCatalog() {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(RND_CATALOG_URL, 'utf8'));
  } catch {
    throw unavailable();
  }
  if (!isPlainObject(parsed) || parsed.schema_version !== 1 ||
      !Array.isArray(parsed.entries)) {
    throw unavailable();
  }
  const seenIssues = new Set();
  const entries = [];
  for (const entry of parsed.entries) {
    if (!exactKeys(entry, RND_KEYS)) throw unavailable();
    if (!Number.isSafeInteger(entry.github) || entry.github <= 0) throw unavailable();
    if (seenIssues.has(entry.github)) throw unavailable();
    if (!validModuleId(entry.module)) throw unavailable();
    if (typeof entry.status !== 'string' || !RND_STATUSES.has(entry.status)) {
      throw unavailable();
    }
    seenIssues.add(entry.github);
    // Only actual catalogue metadata is returned; no installed/enabled/stage
    // fields are inferred for proposed or future modules.
    entries.push({ github: entry.github, module: entry.module, status: entry.status });
  }
  return entries;
}

function ensureSchema(db) {
  db.exec(SCHEMA);
}

function loadOverrides(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw unavailable();
  }
  if (!isPlainObject(parsed)) throw unavailable();
  const overrides = new Map();
  for (const [id, value] of Object.entries(parsed)) {
    if (!isPlainObject(value)) throw unavailable();
    const entry = {};
    if (Object.hasOwn(value, 'enabled')) {
      if (typeof value.enabled !== 'boolean') throw unavailable();
      entry.enabled = value.enabled;
    }
    if (Object.hasOwn(value, 'enforced')) {
      if (typeof value.enforced !== 'boolean') throw unavailable();
      entry.enforced = value.enforced;
    }
    if (Object.keys(entry).length > 0) overrides.set(id, entry);
  }
  return overrides;
}

function loadStored(db, actor) {
  ensureSchema(db);
  const policyRow = db.prepare(
    `SELECT overrides, revision FROM ${POLICY_TABLE} WHERE organization_id = ?`,
  ).get(actor.organizationId);
  let overrides = new Map();
  let revision = 1;
  if (policyRow) {
    overrides = loadOverrides(policyRow.overrides);
    revision = Number.isSafeInteger(policyRow.revision) && policyRow.revision >= 0
      ? policyRow.revision
      : 1;
  }
  const personal = new Map();
  const rows = db.prepare(
    `SELECT module_id, personal FROM ${PERSONAL_TABLE}
     WHERE organization_id = ? AND actor_key = ?`,
  ).all(actor.organizationId, actor.actorKey);
  for (const row of rows) {
    if (!validModuleId(row.module_id)) throw unavailable();
    if (row.personal !== 0 && row.personal !== 1) throw unavailable();
    personal.set(row.module_id, row.personal === 1);
  }
  return { overrides, personal, revision };
}

function resolveAll(manifests, overrides, personal) {
  const entries = manifests.list.map(manifest => {
    let enabled;
    let enforced;
    let personalValue = null;
    let base;
    let reason = null;

    if (manifest.kind !== 'Optional') {
      enabled = manifest.defaultEnabled;
      enforced = manifest.defaultEnabled;
      base = enabled;
      if (!enabled) reason = 'host-disabled';
    } else if (manifest.entitled) {
      enabled = manifest.defaultEnabled;
      enforced = false;
      base = enabled;
      if (!enabled) reason = 'entitlement-required';
    } else {
      const override = overrides.get(manifest.id) ?? {};
      enabled = typeof override.enabled === 'boolean'
        ? override.enabled
        : manifest.defaultEnabled;
      enforced = typeof override.enforced === 'boolean' ? override.enforced : false;
      if (enforced) enabled = true;
      const storedPersonal = personal.get(manifest.id);
      personalValue = !enforced && typeof storedPersonal === 'boolean'
        ? storedPersonal
        : null;
      base = enforced || (enabled && storedPersonal !== false);
      if (!enabled) reason = 'disabled';
      else if (!enforced && storedPersonal === false) reason = 'personal-disabled';
    }

    return {
      manifest,
      enabled,
      enforced,
      personal: personalValue,
      effective: base && reason === null,
      reason,
    };
  });
  const byId = new Map(entries.map(entry => [entry.manifest.id, entry]));

  const propagateDependencies = () => {
    let changed = true;
    while (changed) {
      changed = false;
      for (const entry of entries) {
        if (!entry.effective) continue;
        for (const dependency of entry.manifest.depends) {
          const depEntry = byId.get(dependency);
          if (!depEntry) {
            entry.effective = false;
            entry.reason = 'dependency-unsupported';
            changed = true;
            break;
          }
          if (!depEntry.effective) {
            entry.effective = false;
            entry.reason = 'dependency-disabled';
            changed = true;
            break;
          }
        }
      }
    }
  };

  propagateDependencies();
  // Conflicts resolve deterministically by manifest order: the earlier
  // effective module wins and the later one is blocked.
  for (const entry of entries) {
    if (!entry.effective) continue;
    for (const conflict of entry.manifest.conflicts) {
      const other = byId.get(conflict);
      if (other && other.effective && other.manifest.order < entry.manifest.order) {
        entry.effective = false;
        entry.reason = 'conflict';
        break;
      }
    }
  }
  propagateDependencies();
  return byId;
}

function buildList(manifests, overrides, personal, revision) {
  const resolved = resolveAll(manifests, overrides, personal);
  const items = manifests.list.map(manifest => {
    const entry = resolved.get(manifest.id);
    return {
      id: manifest.id,
      enabled: entry.enabled,
      enforced: entry.enforced,
      personal: entry.personal,
      effective: entry.effective,
      reason: entry.effective ? null : entry.reason,
    };
  });
  return { version: revision, items };
}

function policyResponse(manifests, overrides, personal, revision, rnd) {
  const policy = buildList(manifests, overrides, personal, revision);
  return { version: policy.version, items: policy.items, rnd };
}

function openDomain(ctx, actor) {
  const db = ctx.db;
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw unavailable();
  }
  const manifests = loadManifests();
  const stored = loadStored(db, actor);
  return { db, manifests, stored };
}

function serializeOverrides(manifests, overrides) {
  const order = new Map(manifests.list.map(manifest => [manifest.id, manifest.order]));
  const ids = [...overrides.keys()].sort((a, b) => {
    const delta = (order.get(a) ?? Number.MAX_SAFE_INTEGER) -
      (order.get(b) ?? Number.MAX_SAFE_INTEGER);
    return delta !== 0 ? delta : a.localeCompare(b);
  });
  const output = {};
  for (const id of ids) {
    const entry = overrides.get(id);
    const clean = {};
    if (typeof entry.enabled === 'boolean') clean.enabled = entry.enabled;
    if (typeof entry.enforced === 'boolean') clean.enforced = entry.enforced;
    if (Object.keys(clean).length > 0) output[id] = clean;
  }
  return JSON.stringify(output);
}

function setOverride(overrides, id, patch) {
  const next = { ...(overrides.get(id) ?? {}), ...patch };
  if (Object.keys(next).length === 0) overrides.delete(id);
  else overrides.set(id, next);
}

function listAction(ctx, payload) {
  const actor = actorOf(ctx);
  if (!exactKeys(payload, [])) throw invalid();
  const { manifests, stored } = openDomain(ctx, actor);
  // `items` is a policy projection only (effective permission), never a claim
  // that a module is installed or runnable on any particular device.
  return policyResponse(
    manifests, stored.overrides, stored.personal, stored.revision, loadRndCatalog(),
  );
}

function changeAction(ctx, payload) {
  const actor = actorOf(ctx);
  if (!exactKeys(payload, ['version', 'id', 'kind', 'value']) ||
      !validRevision(payload.version) || !validModuleId(payload.id) ||
      typeof payload.kind !== 'string' || !CHANGE_KINDS.has(payload.kind)) {
    throw invalid();
  }
  const { kind, value, id } = payload;
  if (kind === 'personal') {
    if (value !== null && typeof value !== 'boolean') throw invalid();
  } else if (typeof value !== 'boolean') {
    throw invalid();
  }

  if (kind !== 'personal') assertAdmin(ctx, actor);
  const { db, manifests, stored } = openDomain(ctx, actor);
  if (payload.version !== stored.revision) {
    throw new RequestError(409, 'stale-revision');
  }
  const manifest = manifests.byId.get(id);
  if (!manifest) throw new RequestError(404, 'not-found');
  if (manifest.kind !== 'Optional' || manifest.entitled) {
    throw new RequestError(409, 'module-locked');
  }
  if (typeof ctx.audit !== 'function') throw unavailable();

  const orgResolved = resolveAll(manifests, stored.overrides, new Map());
  const orgEntry = orgResolved.get(id);
  const isRequired = manifests.required.has(id);
  const now = timestamp(ctx);
  let rnd;

  if (kind === 'enabled') {
    if (value === false) {
      if (orgEntry.enforced) throw new RequestError(409, 'module-enforced');
      if (isRequired) throw new RequestError(409, 'module-required');
      for (const candidate of manifests.list) {
        if (candidate.id === id) continue;
        if (!candidate.depends.includes(id)) continue;
        if (orgResolved.get(candidate.id)?.effective) {
          throw new RequestError(409, 'dependency-required');
        }
      }
    } else if (!orgEntry.effective) {
      for (const dependency of manifest.depends) {
        const depEntry = orgResolved.get(dependency);
        if (!depEntry) throw new RequestError(409, 'dependency-unsupported');
        if (!depEntry.effective) {
          throw new RequestError(409, 'dependency-disabled');
        }
      }
      for (const conflict of manifest.conflicts) {
        if (conflict === id) continue;
        if (orgResolved.get(conflict)?.effective) {
          throw new RequestError(409, 'conflict');
        }
      }
    }
    rnd = loadRndCatalog();
    setOverride(stored.overrides, id, { enabled: value });
    if (value === false) {
      db.prepare(
        `DELETE FROM ${PERSONAL_TABLE} WHERE organization_id = ? AND module_id = ?`,
      ).run(actor.organizationId, id);
      stored.personal.delete(id);
    }
  } else if (kind === 'enforced') {
    if (value === true) {
      if (!orgEntry.enabled) throw new RequestError(409, 'module-disabled');
      if (!orgEntry.effective) {
        throw new RequestError(409, orgEntry.reason ?? 'module-disabled');
      }
    }
    rnd = loadRndCatalog();
    setOverride(stored.overrides, id, { enforced: value });
  } else {
    if (!orgEntry.enabled || orgEntry.enforced) {
      throw new RequestError(409, 'personal-not-allowed');
    }
    if (value === false && isRequired) {
      throw new RequestError(409, 'module-required');
    }
    rnd = loadRndCatalog();
    if (value === null) {
      stored.personal.delete(id);
      db.prepare(
        `DELETE FROM ${PERSONAL_TABLE}
         WHERE organization_id = ? AND actor_key = ? AND module_id = ?`,
      ).run(actor.organizationId, actor.actorKey, id);
    } else {
      stored.personal.set(id, value);
      db.prepare(
        `INSERT INTO ${PERSONAL_TABLE}
         (organization_id, actor_key, module_id, personal, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (organization_id, actor_key, module_id) DO UPDATE SET
           personal = excluded.personal,
           updated_at = excluded.updated_at`,
      ).run(actor.organizationId, actor.actorKey, id, value ? 1 : 0, now);
    }
  }

  const revision = stored.revision + 1;
  db.prepare(
    `INSERT INTO ${POLICY_TABLE}
     (organization_id, overrides, revision, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (organization_id) DO UPDATE SET
       overrides = excluded.overrides,
       revision = excluded.revision,
       updated_at = excluded.updated_at`,
  ).run(
    actor.organizationId,
    serializeOverrides(manifests, stored.overrides),
    revision,
    now,
  );
  ctx.audit('modules.change', manifest.id, 'Module policy updated');
  return policyResponse(
    manifests, stored.overrides, stored.personal, revision, rnd,
  );
}

function resetAction(ctx, payload) {
  const actor = actorOf(ctx);
  if (!exactKeys(payload, ['version']) || !validRevision(payload.version)) throw invalid();
  assertAdmin(ctx, actor);
  const { db, manifests, stored } = openDomain(ctx, actor);
  if (payload.version !== stored.revision) {
    throw new RequestError(409, 'stale-revision');
  }
  if (typeof ctx.audit !== 'function') throw unavailable();
  const rnd = loadRndCatalog();
  const revision = stored.revision + 1;
  const now = timestamp(ctx);
  db.prepare(
    `INSERT INTO ${POLICY_TABLE}
     (organization_id, overrides, revision, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (organization_id) DO UPDATE SET
       overrides = excluded.overrides,
       revision = excluded.revision,
       updated_at = excluded.updated_at`,
  ).run(actor.organizationId, '{}', revision, now);
  db.prepare(
    `DELETE FROM ${PERSONAL_TABLE} WHERE organization_id = ?`,
  ).run(actor.organizationId);
  stored.overrides.clear();
  stored.personal.clear();
  ctx.audit('modules.reset', 'console-modules', 'Module policy reset');
  return policyResponse(
    manifests, stored.overrides, stored.personal, revision, rnd,
  );
}

export function modules(ctx, action, payload) {
  switch (action) {
    case 'modules.list': return listAction(ctx, payload);
    case 'modules.change': return changeAction(ctx, payload);
    case 'modules.reset': return resetAction(ctx, payload);
    default: throw new RequestError(404, 'not-found');
  }
}

function verifiedTarget(target) {
  if (!isPlainObject(target)) return null;
  const { platform, role, available } = target;
  if (typeof platform !== 'string' || platform.length === 0 || platform.length > 256) {
    return null;
  }
  if (typeof role !== 'string' || role.length === 0 || role.length > 256) return null;
  if (!Array.isArray(available)) return null;
  const availableIds = new Set();
  for (const id of available) {
    if (!validModuleId(id)) return null;
    availableIds.add(id);
  }
  return {
    platform: platform.toLowerCase(),
    role: role.toLowerCase(),
    available: availableIds,
  };
}

// Deterministic resolution for device/runtime consumers. Policy (`effective`
// / `reason`) and runtime availability (`runtimeAvailable` / `runtimeReason`)
// are reported separately: policy never implies a module is installed or
// supported by a particular device target. Without a verified target, runtime
// availability is unknown (`null`), never optimistically true.
export function resolveModulePolicy(ctx, target) {
  const actor = actorOf(ctx);
  const { manifests, stored } = openDomain(ctx, actor);
  const resolved = resolveAll(manifests, stored.overrides, stored.personal);
  const verified = verifiedTarget(target);
  const runtime = new Map();

  if (verified) {
    for (const manifest of manifests.list) {
      const entry = resolved.get(manifest.id);
      const rolePlatforms = manifest.platforms.get(verified.role);
      let runtimeAvailable = false;
      let runtimeReason = null;
      if (!entry.effective) {
        runtimeReason = entry.reason ?? 'disabled';
      } else if (!manifest.roles.has(verified.role) || !rolePlatforms) {
        runtimeReason = 'role-unsupported';
      } else if (!rolePlatforms.has(verified.platform)) {
        runtimeReason = 'platform-unsupported';
      } else if (!verified.available.has(manifest.id)) {
        runtimeReason = 'not-available';
      } else {
        runtimeAvailable = true;
      }
      runtime.set(manifest.id, { runtimeAvailable, runtimeReason });
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const manifest of manifests.list) {
        const state = runtime.get(manifest.id);
        if (!state.runtimeAvailable) continue;
        for (const dependency of manifest.depends) {
          if (!manifests.byId.has(dependency)) {
            state.runtimeAvailable = false;
            state.runtimeReason = 'dependency-unsupported';
            changed = true;
            break;
          }
          if (!runtime.get(dependency)?.runtimeAvailable) {
            state.runtimeAvailable = false;
            state.runtimeReason = 'dependency-unavailable';
            changed = true;
            break;
          }
        }
      }
    }
  }

  const modules = manifests.list.map(manifest => {
    const entry = resolved.get(manifest.id);
    const state = verified ? runtime.get(manifest.id) : null;
    return {
      id: manifest.id,
      moduleVersion: manifest.version,
      effective: entry.effective,
      reason: entry.effective ? null : entry.reason,
      runtimeAvailable: verified ? state.runtimeAvailable : null,
      runtimeReason: verified
        ? (state.runtimeAvailable ? null : state.runtimeReason)
        : 'target-unverified',
    };
  });
  return { policyRevision: stored.revision, modules };
}
