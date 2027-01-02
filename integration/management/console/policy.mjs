import { createHash, randomUUID } from 'node:crypto';
import { RequestError } from '../server/http.mjs';
import { readPolicyDeliveryState } from './policy-delivery-state.mjs';

const SUPPORTED_MODULES = new Set(['terminal', 'clipboard.text-image']);
const DECLARED_MODULES = new Set(['terminal', 'clipboard.text-image', 'session.view-only']);
const ACTIONS = new Set(['deny', 'approval_required', 'allow']);
const MODES = new Set(['enforce', 'recommend']);
const DELIVERY_STATES = new Set(['pending', 'received', 'applied', 'rejected', 'unverified']);
const PREVIEW_TTL_MS = 5 * 60 * 1000;
const MAX_SAFE_VERSION = Number.MAX_SAFE_INTEGER;
const PAGE_SIZE = 100;
const MAX_PAGES = 25;
const MAX_TARGETS = 1000;
const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_32 = /^[0-9a-f]{32}$/;

const PREVIEW_KEYS = ['id', 'title', 'module', 'action', 'groupId', 'mode', 'enabled', 'version'];
const PUBLISH_KEYS = [...PREVIEW_KEYS, 'digest'];
const ROLLBACK_KEYS = ['id', 'version', 'targetVersion', 'digest'];
const PREVIEW_ROLLBACK_KEYS = ['id', 'version', 'targetVersion'];

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS console_policies (
  organization_id TEXT NOT NULL,
  id TEXT NOT NULL,
  active_version INTEGER NOT NULL CHECK (active_version >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, id)
);
CREATE TABLE IF NOT EXISTS console_policy_versions (
  organization_id TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  title TEXT NOT NULL,
  module TEXT NOT NULL,
  action TEXT NOT NULL,
  group_id TEXT,
  mode TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  source TEXT NOT NULL,
  restored_from INTEGER,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (organization_id, policy_id, version)
);
CREATE TABLE IF NOT EXISTS console_policy_previews (
  digest TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS console_policies_org_updated
  ON console_policies (organization_id, updated_at);
CREATE INDEX IF NOT EXISTS console_policy_versions_org
  ON console_policy_versions (organization_id, policy_id, version);
`;

export function policy(ctx, action, payload) {
  assertContext(ctx);
  assertAdmin(ctx);
  ensureSchema(ctx.db);

  switch (action) {
    case 'policy.list':
      return listAction(ctx, payload);
    case 'policy.preview':
      return previewAction(ctx, payload);
    case 'policy.publish':
      return publishAction(ctx, payload);
    case 'policy.preview-rollback':
      return previewRollbackAction(ctx, payload);
    case 'policy.rollback':
      return rollbackAction(ctx, payload);
    default:
      throw new RequestError(400, 'unknown-action');
  }
}

export function desiredPolicies({ db, organizationId, groupId } = {}) {
  if (!db || typeof db.exec !== 'function') {
    throw new RequestError(500, 'database-unavailable');
  }
  if (!isNonEmptyString(organizationId)) {
    throw new RequestError(400, 'invalid-organization');
  }
  if (groupId !== undefined && groupId !== null && !isNonEmptyString(groupId)) {
    throw new RequestError(400, 'invalid-group');
  }

  ensureSchema(db);
  const group = groupId ?? null;
  const rows = dbAll(
    db,
    `SELECT p.id AS id, v.module AS module, v.action AS action, v.mode AS mode,
            p.active_version AS version
       FROM console_policies p
       JOIN console_policy_versions v
         ON v.organization_id = p.organization_id
        AND v.policy_id = p.id
        AND v.version = p.active_version
      WHERE p.organization_id = ?
        AND v.enabled = 1
        AND (v.group_id IS NULL OR v.group_id = ?)
      ORDER BY v.module ASC, p.id ASC`,
    organizationId,
    group,
  );

  return rows.map((row) => ({
    id: row.id,
    module: row.module,
    action: row.action,
    mode: row.mode,
    version: Number(row.version),
  }));
}

function listAction(ctx, payload) {
  parseListPayload(payload);
  return listResult(ctx);
}

function previewAction(ctx, payload) {
  const request = parsePreviewPayload(payload, false);
  const orgId = organizationIdOf(ctx);
  const actorKey = actorKeyOf(ctx);
  const now = nowOf(ctx);

  const existing = assertEditableVersion(ctx.db, orgId, request);

  const scope = enumerateScope(ctx);
  const sessionRevision = validateRevisions(ctx, scope.scopeRevision);
  const disableWithoutAddressChange = isNoAddressDisable(existing, request);
  const groups = groupsFromDevices(scope.devices);
  const targets = resolveRequestTargets(
    scope.devices,
    groups,
    request.groupId,
    disableWithoutAddressChange,
  );
  const candidate = {
    id: request.id,
    title: request.title,
    module: request.module,
    action: request.action,
    groupId: request.groupId,
    mode: request.mode,
    enabled: request.enabled,
    version: request.version,
  };

  return issuePreview(ctx, {
    orgId,
    actorKey,
    kind: 'publish',
    request,
    candidate,
    scope,
    sessionRevision,
    targets,
    now,
  });
}

function previewRollbackAction(ctx, payload) {
  const request = parseRollbackPayload(payload, false);
  const orgId = organizationIdOf(ctx);
  const actorKey = actorKeyOf(ctx);
  const now = nowOf(ctx);

  const candidate = resolveRollbackTarget(ctx.db, orgId, request);
  const scope = enumerateScope(ctx);
  const sessionRevision = validateRevisions(ctx, scope.scopeRevision);
  const groups = groupsFromDevices(scope.devices);
  const targets = selectTargets(scope.devices, groups, candidate.groupId);

  return issuePreview(ctx, {
    orgId,
    actorKey,
    kind: 'rollback',
    request: {
      id: request.id,
      version: request.version,
      targetVersion: request.targetVersion,
    },
    candidate,
    scope,
    sessionRevision,
    targets,
    now,
  });
}

function issuePreview(ctx, {
  orgId,
  actorKey,
  kind,
  request,
  candidate,
  scope,
  sessionRevision,
  targets,
  now,
}) {
  const analysis = analyzeCandidate(ctx, { orgId, candidate, scope, targets, now });
  const nonce = randomUUID();
  const digest = computeDigest({
    orgId,
    actorKey,
    kind,
    request,
    candidate,
    scopeRevision: scope.scopeRevision,
    sessionRevision,
    ruleset: currentRuleset(ctx.db, orgId),
    targets,
    analysis,
    nonce,
  });

  persistPreview(ctx.db, { digest, orgId, actorKey, kind, request, nonce, now });

  return {
    digest,
    targets: targets.length,
    conflicts: analysis.conflicts,
    different: analysis.different,
    unknown: analysis.unknown,
  };
}

function publishAction(ctx, payload) {
  const request = parsePreviewPayload(payload, true);
  const orgId = organizationIdOf(ctx);
  const actorKey = actorKeyOf(ctx);
  const now = nowOf(ctx);

  const nonce = loadPreview(ctx.db, {
    digest: request.digest,
    orgId,
    actorKey,
    kind: 'publish',
    request,
    now,
  });

  const existing = assertEditableVersion(ctx.db, orgId, request);

  const scope = enumerateScope(ctx);
  const sessionRevision = validateRevisions(ctx, scope.scopeRevision);
  const disableWithoutAddressChange = isNoAddressDisable(existing, request);
  const groups = groupsFromDevices(scope.devices);
  const targets = resolveRequestTargets(
    scope.devices,
    groups,
    request.groupId,
    disableWithoutAddressChange,
  );
  const candidate = {
    id: request.id,
    title: request.title,
    module: request.module,
    action: request.action,
    groupId: request.groupId,
    mode: request.mode,
    enabled: request.enabled,
    version: request.version,
  };
  const analysis = analyzeCandidate(ctx, { orgId, candidate, scope, targets, now });
  const digest = computeDigest({
    orgId,
    actorKey,
    kind: 'publish',
    request,
    candidate,
    scopeRevision: scope.scopeRevision,
    sessionRevision,
    ruleset: currentRuleset(ctx.db, orgId),
    targets,
    analysis,
    nonce,
  });

  if (digest !== request.digest) {
    throw new RequestError(409, 'stale-preview');
  }
  if (targets.length === 0 && !disableWithoutAddressChange) {
    throw new RequestError(409, 'empty-selection');
  }
  if (analysis.conflicts.length > 0) {
    throw new RequestError(409, 'policy-conflict');
  }

  let policyId = request.id;
  const nextVersion = analysis.version;
  if (policyId === null) {
    if (!Number.isSafeInteger(nextVersion) || nextVersion < 1) {
      throw new RequestError(409, 'stale-version');
    }
    policyId = newPolicyId(ctx.db, orgId);
  } else if (!Number.isSafeInteger(nextVersion) || nextVersion <= request.version) {
    throw new RequestError(409, 'stale-version');
  }

  runInTransaction(ctx.db, () => {
    markPreviewUsed(ctx.db, request.digest, now);

    if (request.id === null) {
      const inserted = dbRun(
        ctx.db,
        `INSERT INTO console_policies
           (organization_id, id, active_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        orgId,
        policyId,
        nextVersion,
        now,
        now,
      );
      if (Number(inserted.changes) !== 1) {
        throw new RequestError(409, 'stale-version');
      }
    }

    insertVersion(ctx.db, {
      orgId,
      policyId,
      version: nextVersion,
      title: request.title,
      module: request.module,
      action: request.action,
      groupId: request.groupId,
      mode: request.mode,
      enabled: request.enabled,
      source: 'console',
      restoredFrom: null,
      now,
      actorKey,
    });

    if (request.id !== null) {
      const updated = dbRun(
        ctx.db,
        `UPDATE console_policies
            SET active_version = ?, updated_at = ?
          WHERE organization_id = ? AND id = ? AND active_version = ?`,
        nextVersion,
        now,
        orgId,
        policyId,
        request.version,
      );
      if (Number(updated.changes) !== 1) {
        throw new RequestError(409, 'stale-version');
      }
    }
  });

  const result = listResult(ctx);
  auditEvent(ctx, 'policy.publish', policyId, `published version ${nextVersion}`, request.groupId);
  return result;
}

function rollbackAction(ctx, payload) {
  const request = parseRollbackPayload(payload, true);
  const orgId = organizationIdOf(ctx);
  const actorKey = actorKeyOf(ctx);
  const now = nowOf(ctx);

  const nonce = loadPreview(ctx.db, {
    digest: request.digest,
    orgId,
    actorKey,
    kind: 'rollback',
    request: {
      id: request.id,
      version: request.version,
      targetVersion: request.targetVersion,
    },
    now,
  });

  const candidate = resolveRollbackTarget(ctx.db, orgId, request);
  const scope = enumerateScope(ctx);
  const sessionRevision = validateRevisions(ctx, scope.scopeRevision);
  const groups = groupsFromDevices(scope.devices);
  const targets = selectTargets(scope.devices, groups, candidate.groupId);
  const analysis = analyzeCandidate(ctx, { orgId, candidate, scope, targets, now });
  const digest = computeDigest({
    orgId,
    actorKey,
    kind: 'rollback',
    request: {
      id: request.id,
      version: request.version,
      targetVersion: request.targetVersion,
    },
    candidate,
    scopeRevision: scope.scopeRevision,
    sessionRevision,
    ruleset: currentRuleset(ctx.db, orgId),
    targets,
    analysis,
    nonce,
  });

  if (digest !== request.digest) {
    throw new RequestError(409, 'stale-preview');
  }
  if (targets.length === 0) {
    throw new RequestError(409, 'empty-selection');
  }
  if (analysis.conflicts.length > 0) {
    throw new RequestError(409, 'policy-conflict');
  }

  const nextVersion = analysis.version;
  if (!Number.isSafeInteger(nextVersion) || nextVersion <= request.version) {
    throw new RequestError(409, 'stale-version');
  }

  runInTransaction(ctx.db, () => {
    markPreviewUsed(ctx.db, request.digest, now);

    insertVersion(ctx.db, {
      orgId,
      policyId: request.id,
      version: nextVersion,
      title: candidate.title,
      module: candidate.module,
      action: candidate.action,
      groupId: candidate.groupId,
      mode: candidate.mode,
      enabled: candidate.enabled,
      source: 'console',
      restoredFrom: request.targetVersion,
      now,
      actorKey,
    });

    const updated = dbRun(
      ctx.db,
      `UPDATE console_policies
          SET active_version = ?, updated_at = ?
        WHERE organization_id = ? AND id = ? AND active_version = ?`,
      nextVersion,
      now,
      orgId,
      request.id,
      request.version,
    );
    if (Number(updated.changes) !== 1) {
      throw new RequestError(409, 'stale-version');
    }
  });

  const result = listResult(ctx);
  auditEvent(
    ctx,
    'policy.rollback',
    request.id,
    `restored version ${request.targetVersion} as version ${nextVersion}`,
    candidate.groupId,
  );
  return result;
}

function listResult(ctx) {
  const orgId = organizationIdOf(ctx);
  const scope = enumerateScope(ctx);
  validateRevisions(ctx, scope.scopeRevision);
  const groups = groupsFromDevices(scope.devices);
  const delivery = createDeliveryTracker(ctx, {
    orgId,
    scope,
    now: nowOf(ctx),
  });

  const rows = dbAll(
    ctx.db,
    `SELECT p.id AS id, p.active_version AS version, p.updated_at AS updatedAt,
            v.title AS title, v.module AS module, v.action AS action,
            v.group_id AS groupId, v.mode AS mode, v.enabled AS enabled,
            v.source AS source, v.created_at AS createdAt
       FROM console_policies p
       JOIN console_policy_versions v
         ON v.organization_id = p.organization_id
        AND v.policy_id = p.id
        AND v.version = p.active_version
      WHERE p.organization_id = ?`,
    orgId,
  );

  const versionRows = dbAll(
    ctx.db,
    `SELECT policy_id AS policyId, version AS version
       FROM console_policy_versions
      WHERE organization_id = ?
      ORDER BY policy_id ASC, version ASC`,
    orgId,
  );
  const versionsByPolicy = new Map();
  for (const row of versionRows) {
    const versions = versionsByPolicy.get(row.policyId) ?? [];
    versions.push(Number(row.version));
    versionsByPolicy.set(row.policyId, versions);
  }

  const detailCache = new Map();
  const items = rows.map((row) => {
    const groupId = row.groupId ?? null;
    const enabled = Boolean(Number(row.enabled));
    const targets = groupId === null
      ? scope.devices
      : scope.devices.filter((device) => device.group && device.group.id === groupId);
    const stats = enabled
      ? analyzeSelection(
        ctx,
        targets,
        row.module,
        row.action,
        Number(row.version),
        Number(row.createdAt),
        scope.scopeRevision,
        detailCache,
      )
      : { compliant: 0, unknown: targets.length };
    const versions = versionsByPolicy.get(row.id) ?? [Number(row.version)];
    versions.sort((a, b) => a - b);
    const deliverySummary = delivery.summarize({
      id: row.id,
      version: Number(row.version),
      enabled,
      targets,
    });
    return {
      id: row.id,
      title: row.title,
      module: row.module,
      action: row.action,
      groupId,
      mode: row.mode,
      enabled,
      version: Number(row.version),
      updatedAt: Number(row.updatedAt),
      targets: targets.length,
      compliant: stats.compliant,
      unknown: stats.unknown,
      delivery: deliverySummary,
      source: row.source,
      versions,
    };
  });

  items.sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return compareStrings(a.id, b.id);
  });

  return { items, groups };
}

function createDeliveryTracker(ctx, { orgId, scope, now }) {
  const targetRecords = loadPolicyTargets(ctx, scope);
  const desiredByGroup = new Map();
  const deviceEntries = new Map();
  const reader = typeof ctx.readPolicyDeliveryState === 'function'
    ? ctx.readPolicyDeliveryState
    : readPolicyDeliveryState;

  function desiredForGroup(groupId) {
    if (!desiredByGroup.has(groupId)) {
      desiredByGroup.set(
        groupId,
        desiredPolicies({ db: ctx.db, organizationId: orgId, groupId }),
      );
    }
    return desiredByGroup.get(groupId);
  }

  function evaluateDevice(device) {
    if (deviceEntries.has(device.id)) return deviceEntries.get(device.id);
    const record = targetRecords ? targetRecords.get(device.id) : undefined;
    let entry;
    if (!validDeliveryRecord(device, record)) {
      entry = { valid: false, desired: null, state: 'unverified' };
    } else {
      const policies = desiredForGroup(record.groupId ?? null);
      const raw = reader({
        db: ctx.db,
        organization: orgId,
        record,
        policies,
        now,
      });
      entry = {
        valid: true,
        desired: policies,
        state: DELIVERY_STATES.has(raw) ? raw : 'unverified',
      };
    }
    deviceEntries.set(device.id, entry);
    return entry;
  }

  function summarize({ id, version, enabled, targets }) {
    const summary = {
      pending: 0,
      received: 0,
      applied: 0,
      rejected: 0,
      unverified: 0,
    };
    if (!enabled) {
      summary.unverified = targets.length;
      return summary;
    }
    for (const device of targets) {
      const entry = evaluateDevice(device);
      if (entry.valid && desiredIncludesPolicy(entry.desired, id, version)) {
        summary[entry.state] += 1;
      } else {
        summary.unverified += 1;
      }
    }
    return summary;
  }

  return { summarize };
}

function loadPolicyTargets(ctx, scope) {
  if (!ctx.registry || typeof ctx.registry.consolePolicyTargets !== 'function') {
    return null;
  }
  const records = ctx.registry.consolePolicyTargets(ctx.member, scope.scopeRevision);
  return records instanceof Map ? records : null;
}

function validDeliveryRecord(device, record) {
  if (!isRecord(record)) return false;
  if (record.id !== device.id) return false;
  if (!isHex64(record.editVersion) || record.editVersion !== device.editVersion) {
    return false;
  }
  if (!isValidBinding(record.binding)) return false;
  if (!recordSiteMatches(record.site, device.site.id)) return false;
  const deviceGroupId = device.group ? device.group.id : null;
  if ((record.groupId ?? null) !== deviceGroupId) return false;
  return true;
}

function isValidBinding(value) {
  if (typeof value !== 'string') return false;
  if (HEX_64.test(value) || HEX_32.test(value)) return true;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}

function recordSiteMatches(site, expectedId) {
  if (typeof site === 'string') return site === expectedId;
  if (isRecord(site)) return site.id === expectedId;
  return false;
}

function desiredIncludesPolicy(policies, id, version) {
  for (const entry of policies) {
    if (entry && entry.id === id && entry.version === version) return true;
  }
  return false;
}

function analyzeCandidate(ctx, { orgId, candidate, scope, targets }) {
  const conflicts = findConflicts(ctx.db, orgId, candidate);
  const details = new Map();
  for (const device of targets) {
    details.set(device.id, fetchDeviceDetail(ctx, device, scope.scopeRevision));
  }
  const observedMax = maxObservedVersion(details, candidate.module);
  const version = allocateNextVersion(
    ctx.db,
    orgId,
    candidate.module,
    candidate.id,
    observedMax,
    candidate.version,
  );
  const stats = evaluateSelection(
    targets,
    details,
    candidate.module,
    candidate.action,
  );
  return {
    conflicts,
    different: stats.different,
    unknown: stats.unknown,
    compliant: stats.compliant,
    version,
    evidence: evidenceForDigest(targets, details, candidate.module),
  };
}

function analyzeSelection(ctx, targets, module, action, version, publishedAt, scopeRevision, detailCache) {
  let compliant = 0;
  let different = 0;
  let unknown = 0;

  for (const device of targets) {
    let detail;
    if (detailCache.has(device.id)) {
      detail = detailCache.get(device.id);
    } else {
      detail = fetchDeviceDetail(ctx, device, scopeRevision);
      detailCache.set(device.id, detail);
    }
    const outcome = evaluateTarget(device, detail, module, action, version, publishedAt);
    if (outcome === 'compliant') compliant += 1;
    else if (outcome === 'different') different += 1;
    else unknown += 1;
  }

  return { compliant, different, unknown };
}

function evaluateSelection(targets, details, module, action) {
  let compliant = 0;
  let different = 0;
  let unknown = 0;

  for (const device of targets) {
    const outcome = evaluatePreviewTarget(
      device,
      details.get(device.id) ?? null,
      module,
      action,
    );
    if (outcome === 'compliant') compliant += 1;
    else if (outcome === 'different') different += 1;
    else unknown += 1;
  }

  return { compliant, different, unknown };
}

function evaluatePreviewTarget(device, detail, module, action) {
  if (!reportConfirmed(device)) return 'unknown';
  if (!reportConfirmed(detail)) return 'unknown';
  if (!isRecord(detail.policyEvidence)) return 'unknown';
  const raw = detail.policyEvidence[module];
  if (raw === null || raw === undefined) return 'unknown';
  const parsed = validEvidenceEntry(raw);
  if (!parsed) return 'unknown';

  const matches =
    parsed.effective === action &&
    !(parsed.local === 'deny' && action !== 'deny');
  return matches ? 'compliant' : 'different';
}

function evaluateTarget(device, detail, module, action, version, publishedAt) {
  if (!reportConfirmed(device)) return 'unknown';
  if (!reportConfirmed(detail)) return 'unknown';
  if (!isRecord(detail.policyEvidence)) return 'unknown';
  const raw = detail.policyEvidence[module];
  if (raw === null || raw === undefined) return 'unknown';
  const parsed = validEvidenceEntry(raw);
  if (!parsed) return 'unknown';

  const matches =
    parsed.version === version &&
    parsed.effective === action &&
    !(parsed.local === 'deny' && action !== 'deny');

  if (parsed.receivedMs < publishedAt) {
    return matches ? 'unknown' : 'different';
  }
  return matches ? 'compliant' : 'different';
}

function validEvidenceEntry(raw) {
  if (!isRecord(raw)) return null;
  if (!Number.isSafeInteger(raw.version) || raw.version < 1) return null;
  if (raw.local !== 'allow' && raw.local !== 'deny') return null;
  if (!ACTIONS.has(raw.effective)) return null;
  if (raw.local === 'deny' && raw.effective !== 'deny') return null;
  if (typeof raw.receivedAt !== 'string') return null;
  const receivedMs = Date.parse(raw.receivedAt);
  if (!Number.isFinite(receivedMs)) return null;
  return {
    version: raw.version,
    local: raw.local,
    effective: raw.effective,
    receivedMs,
  };
}

function maxObservedVersion(details, module) {
  let max = 0;
  for (const detail of details.values()) {
    if (!isRecord(detail) || !isRecord(detail.policyEvidence)) continue;
    const raw = detail.policyEvidence[module];
    if (!isRecord(raw)) continue;
    if (Number.isSafeInteger(raw.version) && raw.version > max) {
      max = raw.version;
    }
  }
  return max;
}

function allocateNextVersion(db, orgId, module, policyId, observedMax, currentVersion) {
  let max = Number.isSafeInteger(observedMax) && observedMax > 0 ? observedMax : 0;
  if (Number.isSafeInteger(currentVersion) && currentVersion > max) {
    max = currentVersion;
  }
  max = Math.max(
    max,
    dbMaxVersion(
      db,
      `SELECT MAX(version) AS maxVersion
         FROM console_policy_versions
        WHERE organization_id = ? AND module = ?`,
      orgId,
      module,
    ),
  );
  if (policyId !== null && policyId !== undefined) {
    max = Math.max(
      max,
      dbMaxVersion(
        db,
        `SELECT MAX(version) AS maxVersion
           FROM console_policy_versions
          WHERE organization_id = ? AND policy_id = ?`,
        orgId,
        policyId,
      ),
    );
  }
  if (max >= MAX_SAFE_VERSION) {
    throw new RequestError(409, 'stale-version');
  }
  const next = max + 1;
  if (!Number.isSafeInteger(next) || next < 1) {
    throw new RequestError(409, 'stale-version');
  }
  return next;
}

function dbMaxVersion(db, sql, ...params) {
  const row = dbOne(db, sql, ...params);
  if (!row) return 0;
  const value = Number(row.maxVersion);
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (!Number.isSafeInteger(value)) return MAX_SAFE_VERSION;
  return value;
}

function evidenceForDigest(targets, details, module) {
  return targets
    .map((device) => {
      const detail = details.get(device.id) ?? null;
      if (!detail) return [device.id, device.editVersion, null];
      const raw = isRecord(detail.policyEvidence) ? detail.policyEvidence[module] : null;
      let summary = null;
      if (isRecord(raw)) {
        summary = [
          Number.isSafeInteger(raw.version) ? raw.version : null,
          typeof raw.local === 'string' ? raw.local : null,
          typeof raw.effective === 'string' ? raw.effective : null,
          typeof raw.receivedAt === 'string' ? raw.receivedAt : null,
        ];
      } else if (raw !== null && raw !== undefined) {
        summary = 'invalid';
      }
      return [
        device.id,
        device.editVersion,
        typeof detail.reportState === 'string' ? detail.reportState : null,
        detail.reportSuspended === true,
        summary,
      ];
    })
    .sort((a, b) => compareStrings(a[0], b[0]));
}

function reportConfirmed(device) {
  if (!isRecord(device)) return false;
  if (device.reportSuspended === true) return false;
  if (typeof device.reportState === 'string' && device.reportState !== 'normal') return false;
  return true;
}

function findConflicts(db, orgId, candidate) {
  if (!candidate.enabled) return [];
  const rows = dbAll(
    db,
    `SELECT p.id AS id, v.module AS module, v.action AS action,
            v.group_id AS groupId, v.mode AS mode, v.enabled AS enabled
       FROM console_policies p
       JOIN console_policy_versions v
         ON v.organization_id = p.organization_id
        AND v.policy_id = p.id
        AND v.version = p.active_version
      WHERE p.organization_id = ?`,
    orgId,
  );

  const conflicts = [];
  for (const row of rows) {
    if (candidate.id !== null && candidate.id !== undefined && row.id === candidate.id) continue;
    if (!Number(row.enabled)) continue;
    if (row.module !== candidate.module) continue;
    const rowGroup = row.groupId ?? null;
    const overlaps =
      candidate.groupId === null || rowGroup === null || candidate.groupId === rowGroup;
    if (!overlaps) continue;
    conflicts.push(row.id);
  }
  conflicts.sort(compareStrings);
  return [...new Set(conflicts)];
}

function currentRuleset(db, orgId) {
  const rows = dbAll(
    db,
    `SELECT p.id AS id, p.active_version AS version, v.title AS title,
            v.module AS module, v.action AS action, v.group_id AS groupId,
            v.mode AS mode, v.enabled AS enabled
       FROM console_policies p
       JOIN console_policy_versions v
         ON v.organization_id = p.organization_id
        AND v.policy_id = p.id
        AND v.version = p.active_version
      WHERE p.organization_id = ?`,
    orgId,
  );
  return rows
    .map((row) => [
      row.id,
      Number(row.version),
      row.title,
      row.module,
      row.action,
      row.groupId ?? null,
      row.mode,
      Boolean(Number(row.enabled)),
    ])
    .sort((a, b) => compareStrings(a[0], b[0]));
}

function computeDigest({ orgId, actorKey, kind, request, candidate, scopeRevision, sessionRevision, ruleset, targets, analysis, nonce }) {
  const state = {
    organizationId: orgId,
    actorKey,
    kind,
    request: canonicalPreviewRequest(kind, request),
    candidate: canonicalCandidate(candidate),
    scopeRevision,
    sessionRevision,
    targets: targetPairs(targets),
    ruleset,
    analysis: {
      version: analysis.version,
      conflicts: analysis.conflicts,
      different: analysis.different,
      unknown: analysis.unknown,
      compliant: analysis.compliant,
      evidence: analysis.evidence,
    },
    nonce,
  };
  return createHash('sha256').update(JSON.stringify(state)).digest('hex');
}

function targetPairs(targets) {
  return targets
    .map((device) => [device.id, device.editVersion])
    .sort((a, b) => compareStrings(a[0], b[0]));
}

function canonicalRequest(request) {
  return {
    id: request.id,
    title: request.title,
    module: request.module,
    action: request.action,
    groupId: request.groupId,
    mode: request.mode,
    enabled: request.enabled,
    version: request.version,
  };
}

function canonicalCandidate(candidate) {
  return {
    id: candidate.id,
    title: candidate.title,
    module: candidate.module,
    action: candidate.action,
    groupId: candidate.groupId ?? null,
    mode: candidate.mode,
    enabled: Boolean(candidate.enabled),
    version: candidate.version,
  };
}

function canonicalPreviewRequest(kind, request) {
  if (kind === 'rollback') {
    return {
      id: request.id,
      version: request.version,
      targetVersion: request.targetVersion,
    };
  }
  return canonicalRequest(request);
}

function persistPreview(db, { digest, orgId, actorKey, kind, request, nonce, now }) {
  const inserted = dbRun(
    db,
    `INSERT INTO console_policy_previews
       (digest, organization_id, actor_key, payload_json, expires_at, used_at, created_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?)`,
    digest,
    orgId,
    actorKey,
    JSON.stringify({ kind, request: canonicalPreviewRequest(kind, request), nonce }),
    now + PREVIEW_TTL_MS,
    now,
  );
  if (Number(inserted.changes) !== 1) {
    throw new RequestError(503, 'preview-unavailable');
  }
}

function loadPreview(db, { digest, orgId, actorKey, kind, request, now }) {
  const preview = dbOne(
    db,
    `SELECT organization_id AS organizationId, actor_key AS actorKey,
            payload_json AS payloadJson, expires_at AS expiresAt, used_at AS usedAt
       FROM console_policy_previews
      WHERE digest = ?`,
    digest,
  );
  if (!preview) throw new RequestError(409, 'stale-preview');
  if (preview.organizationId !== orgId || preview.actorKey !== actorKey) {
    throw new RequestError(409, 'stale-preview');
  }
  if (preview.usedAt !== null && preview.usedAt !== undefined) {
    throw new RequestError(409, 'preview-used');
  }
  if (now >= Number(preview.expiresAt)) {
    throw new RequestError(409, 'preview-expired');
  }

  let envelope;
  try {
    envelope = JSON.parse(preview.payloadJson);
  } catch {
    throw new RequestError(409, 'stale-preview');
  }
  if (!isRecord(envelope) || envelope.kind !== kind || !isNonEmptyString(envelope.nonce)) {
    throw new RequestError(409, 'stale-preview');
  }
  if (!isRecord(envelope.request)) {
    throw new RequestError(409, 'stale-preview');
  }
  if (
    JSON.stringify(envelope.request) !==
    JSON.stringify(canonicalPreviewRequest(kind, request))
  ) {
    throw new RequestError(409, 'stale-preview');
  }
  return envelope.nonce;
}

function markPreviewUsed(db, digest, now) {
  const marked = dbRun(
    db,
    `UPDATE console_policy_previews
        SET used_at = ?
      WHERE digest = ? AND used_at IS NULL`,
    now,
    digest,
  );
  if (Number(marked.changes) !== 1) {
    throw new RequestError(409, 'preview-used');
  }
}

function runInTransaction(db, work) {
  const savepoint = 'policy_write';
  db.exec(`SAVEPOINT ${savepoint}`);
  try {
    const result = work();
    db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return result;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch {
      // Preserve the original failure when rollback itself cannot complete.
    }
    throw error;
  }
}

function assertEditableVersion(db, orgId, request) {
  if (request.id === null) {
    if (request.version !== 0) {
      throw new RequestError(409, 'stale-version');
    }
    return null;
  }
  const row = dbOne(
    db,
    `SELECT p.active_version AS activeVersion, v.group_id AS groupId, v.module AS module
       FROM console_policies p
       LEFT JOIN console_policy_versions v
         ON v.organization_id = p.organization_id
        AND v.policy_id = p.id
        AND v.version = p.active_version
      WHERE p.organization_id = ? AND p.id = ?`,
    orgId,
    request.id,
  );
  if (!row) throw new RequestError(404, 'policy-not-found');
  if (Number(row.activeVersion) !== request.version) {
    throw new RequestError(409, 'stale-version');
  }
  return { groupId: row.groupId ?? null, module: row.module ?? null };
}

function isNoAddressDisable(existing, request) {
  if (!existing) return false;
  if (request.enabled !== false) return false;
  if (existing.module !== request.module) return false;
  return existing.groupId === (request.groupId ?? null);
}

function resolveRequestTargets(devices, groups, groupId, allowMissingOrEmpty) {
  if (!allowMissingOrEmpty) {
    return selectTargets(devices, groups, groupId);
  }
  if (groupId === null) return devices;
  return devices.filter((device) => device.group && device.group.id === groupId);
}

function resolveRollbackTarget(db, orgId, request) {
  const current = dbOne(
    db,
    `SELECT active_version AS activeVersion
       FROM console_policies
      WHERE organization_id = ? AND id = ?`,
    orgId,
    request.id,
  );
  if (!current) throw new RequestError(404, 'policy-not-found');

  const activeVersion = Number(current.activeVersion);
  if (activeVersion !== request.version) {
    throw new RequestError(409, 'stale-version');
  }

  const target = dbOne(
    db,
    `SELECT version AS version, title AS title, module AS module,
            action AS action, group_id AS groupId, mode AS mode, enabled AS enabled
       FROM console_policy_versions
      WHERE organization_id = ? AND policy_id = ? AND version = ?`,
    orgId,
    request.id,
    request.targetVersion,
  );
  if (!target) throw new RequestError(404, 'version-not-found');
  if (request.targetVersion >= request.version) {
    throw new RequestError(400, 'invalid-rollback');
  }
  if (!SUPPORTED_MODULES.has(target.module)) {
    throw new RequestError(400, 'unsupported-module');
  }

  return {
    id: request.id,
    title: target.title,
    module: target.module,
    action: target.action,
    groupId: target.groupId ?? null,
    mode: target.mode,
    enabled: Boolean(Number(target.enabled)),
    version: activeVersion,
  };
}

function insertVersion(db, {
  orgId,
  policyId,
  version,
  title,
  module,
  action,
  groupId,
  mode,
  enabled,
  source,
  restoredFrom,
  now,
  actorKey,
}) {
  const inserted = dbRun(
    db,
    `INSERT INTO console_policy_versions
       (organization_id, policy_id, version, title, module, action, group_id,
        mode, enabled, source, restored_from, created_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    orgId,
    policyId,
    version,
    title,
    module,
    action,
    groupId,
    mode,
    enabled ? 1 : 0,
    source,
    restoredFrom,
    now,
    actorKey,
  );
  if (Number(inserted.changes) !== 1) {
    throw new RequestError(409, 'stale-version');
  }
}

function newPolicyId(db, orgId) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = randomUUID();
    const existing = dbOne(
      db,
      `SELECT 1 AS found FROM console_policies WHERE organization_id = ? AND id = ?`,
      orgId,
      id,
    );
    if (!existing) return id;
  }
  throw new RequestError(500, 'policy-id-unavailable');
}

function enumerateScope(ctx) {
  if (!ctx.registry || typeof ctx.registry.list !== 'function') {
    throw new RequestError(502, 'registry-unavailable');
  }

  const devices = [];
  const seenIds = new Set();
  const seenCursors = new Set();
  let cursor = null;
  let scopeRevision;
  let done = false;
  let pages = 0;

  while (!done) {
    if (pages >= MAX_PAGES) {
      throw new RequestError(409, 'target-limit');
    }
    pages += 1;

    const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (cursor !== null) params.set('cursor', cursor);
    const page = ctx.registry.list(ctx.member, params);

    if (!isRecord(page) || !Array.isArray(page.items)) {
      throw new RequestError(502, 'registry-invalid');
    }
    if (!isHex64(page.scopeRevision)) {
      throw new RequestError(502, 'registry-invalid');
    }
    if (scopeRevision === undefined) {
      scopeRevision = page.scopeRevision;
    } else if (page.scopeRevision !== scopeRevision) {
      throw new RequestError(409, 'scope-changed');
    }

    if (devices.length + page.items.length > MAX_TARGETS) {
      throw new RequestError(409, 'target-limit');
    }

    for (const raw of page.items) {
      const device = normalizeDevice(raw);
      if (seenIds.has(device.id)) {
        throw new RequestError(502, 'registry-invalid');
      }
      seenIds.add(device.id);
      devices.push(device);
    }

    const next = page.nextCursor;
    if (next === null || next === undefined || next === '') {
      done = true;
    } else {
      if (typeof next !== 'string' || seenCursors.has(next)) {
        throw new RequestError(502, 'registry-invalid');
      }
      seenCursors.add(next);
      cursor = next;
    }
  }

  devices.sort((a, b) => compareStrings(a.id, b.id));
  return { devices, scopeRevision };
}

function normalizeDevice(raw) {
  if (!isRecord(raw) || !isNonEmptyString(raw.id)) {
    throw new RequestError(502, 'registry-invalid');
  }
  if (!isHex64(raw.editVersion)) {
    throw new RequestError(502, 'registry-invalid');
  }
  if (!isRecord(raw.site) || !isNonEmptyString(raw.site.id)) {
    throw new RequestError(502, 'registry-invalid');
  }

  let group = null;
  if (raw.group !== null && raw.group !== undefined) {
    if (!isRecord(raw.group) || !isNonEmptyString(raw.group.id)) {
      throw new RequestError(502, 'registry-invalid');
    }
    group = {
      id: raw.group.id,
      label: typeof raw.group.label === 'string' ? raw.group.label : raw.group.id,
    };
  }

  return {
    id: raw.id,
    editVersion: raw.editVersion,
    site: {
      id: raw.site.id,
      label: typeof raw.site.label === 'string' ? raw.site.label : raw.site.id,
    },
    group,
    reportState: raw.reportState,
    reportSuspended: raw.reportSuspended === true,
  };
}

function groupsFromDevices(devices) {
  const groups = new Map();
  for (const device of devices) {
    if (!device.group) continue;
    if (!groups.has(device.group.id)) {
      groups.set(device.group.id, {
        id: device.group.id,
        label: device.group.label,
        siteId: device.site.id,
      });
    }
  }
  return [...groups.values()].sort((a, b) => compareStrings(a.id, b.id));
}

function selectTargets(devices, groups, groupId) {
  if (groupId === null) return devices;
  const exists = groups.some((group) => group.id === groupId);
  if (!exists) throw new RequestError(404, 'group-not-found');
  return devices.filter((device) => device.group && device.group.id === groupId);
}

function fetchDeviceDetail(ctx, device, expectedScopeRevision) {
  if (!ctx.registry || typeof ctx.registry.detail !== 'function') return null;
  const detail = ctx.registry.detail(ctx.member, device.id, true);
  if (detail === null || detail === undefined) return null;
  if (!isRecord(detail)) throw new RequestError(502, 'registry-invalid');
  if (!isHex64(detail.scopeRevision)) throw new RequestError(502, 'registry-invalid');
  if (detail.scopeRevision !== expectedScopeRevision) {
    throw new RequestError(409, 'stale-scope');
  }
  validateRevisions(ctx, detail.scopeRevision);
  if (!isRecord(detail.device)) throw new RequestError(502, 'registry-invalid');
  const deviceDetail = detail.device;
  if (deviceDetail.id !== device.id) throw new RequestError(502, 'registry-invalid');
  if (!isHex64(deviceDetail.editVersion)) {
    throw new RequestError(502, 'registry-invalid');
  }
  if (deviceDetail.editVersion !== device.editVersion) {
    throw new RequestError(409, 'stale-scope');
  }
  return deviceDetail;
}

function validateRevisions(ctx, scopeRevision) {
  if (!isHex64(scopeRevision)) {
    throw new RequestError(502, 'registry-invalid');
  }

  const sessionScope = isRecord(ctx.session) ? ctx.session.scopeRevision : undefined;
  if (!isHex64(sessionScope)) {
    throw new RequestError(409, 'stale-scope');
  }
  if (sessionScope !== scopeRevision) {
    throw new RequestError(409, 'stale-scope');
  }

  const scopeCandidates = [
    ctx.expectedScopeRevision,
    ctx.scopeRevision,
    isRecord(ctx.revisions) ? ctx.revisions.scopeRevision : undefined,
  ];
  for (const expected of scopeCandidates) {
    if (expected === undefined || expected === null) continue;
    if (!isHex64(expected)) {
      throw new RequestError(409, 'stale-scope');
    }
    if (expected !== scopeRevision) {
      throw new RequestError(409, 'stale-scope');
    }
  }

  const sessionRevision = ctx.sessionRevision;
  if (!isHex32(sessionRevision)) {
    throw new RequestError(409, 'stale-session');
  }
  const expectedSession = ctx.expectedSessionRevision;
  if (expectedSession !== undefined && expectedSession !== null) {
    if (!isHex32(expectedSession) || expectedSession !== sessionRevision) {
      throw new RequestError(409, 'stale-session');
    }
  }
  return sessionRevision;
}

function parseListPayload(payload) {
  const value = payload === undefined ? {} : payload;
  if (!isRecord(value)) throw new RequestError(400, 'invalid-payload');
  assertExactKeys(value, []);
  return value;
}

function parsePreviewPayload(payload, withDigest) {
  if (!isRecord(payload)) throw new RequestError(400, 'invalid-payload');
  assertExactKeys(payload, withDigest ? PUBLISH_KEYS : PREVIEW_KEYS);

  const id = payload.id;
  if (id !== null && !isNonEmptyString(id)) {
    throw new RequestError(400, 'invalid-payload');
  }
  if (!isNonEmptyString(payload.title) || payload.title.length > 200 || payload.title.trim() === '') {
    throw new RequestError(400, 'invalid-payload');
  }
  if (!DECLARED_MODULES.has(payload.module)) {
    throw new RequestError(400, 'invalid-payload');
  }
  if (!SUPPORTED_MODULES.has(payload.module)) {
    throw new RequestError(400, 'unsupported-module');
  }
  if (!ACTIONS.has(payload.action)) {
    throw new RequestError(400, 'invalid-payload');
  }
  const groupId = payload.groupId;
  if (groupId !== null && !isNonEmptyString(groupId)) {
    throw new RequestError(400, 'invalid-payload');
  }
  if (!MODES.has(payload.mode)) {
    throw new RequestError(400, 'invalid-payload');
  }
  if (typeof payload.enabled !== 'boolean') {
    throw new RequestError(400, 'invalid-payload');
  }
  if (!Number.isSafeInteger(payload.version) || payload.version < 0) {
    throw new RequestError(400, 'invalid-payload');
  }

  const request = {
    id,
    title: payload.title,
    module: payload.module,
    action: payload.action,
    groupId,
    mode: payload.mode,
    enabled: payload.enabled,
    version: payload.version,
  };

  if (withDigest) {
    request.digest = parseDigest(payload.digest);
  }

  return request;
}

function parseRollbackPayload(payload, withDigest) {
  if (!isRecord(payload)) throw new RequestError(400, 'invalid-payload');
  assertExactKeys(payload, withDigest ? ROLLBACK_KEYS : PREVIEW_ROLLBACK_KEYS);
  if (!isNonEmptyString(payload.id)) {
    throw new RequestError(400, 'invalid-payload');
  }
  if (!Number.isSafeInteger(payload.version) || payload.version < 0) {
    throw new RequestError(400, 'invalid-payload');
  }
  if (!Number.isSafeInteger(payload.targetVersion) || payload.targetVersion < 0) {
    throw new RequestError(400, 'invalid-payload');
  }
  const request = {
    id: payload.id,
    version: payload.version,
    targetVersion: payload.targetVersion,
  };
  if (withDigest) {
    request.digest = parseDigest(payload.digest);
  }
  return request;
}

function parseDigest(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
    throw new RequestError(400, 'invalid-payload');
  }
  return value;
}

function assertExactKeys(value, expectedKeys) {
  const keys = Object.keys(value);
  if (keys.length !== expectedKeys.length) {
    throw new RequestError(400, 'invalid-payload');
  }
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      throw new RequestError(400, 'invalid-payload');
    }
  }
}

function assertContext(ctx) {
  if (!isRecord(ctx)) throw new RequestError(500, 'invalid-context');
}

function assertAdmin(ctx) {
  if (typeof ctx.requireAdmin === 'function') {
    ctx.requireAdmin();
    if (ctx.admin === false) throw new RequestError(403, 'admin-required');
    return;
  }
  if (ctx.admin !== true) throw new RequestError(403, 'admin-required');
}

function organizationIdOf(ctx) {
  const id = ctx.session && ctx.session.organization
    ? ctx.session.organization.id
    : null;
  if (!isNonEmptyString(id)) throw new RequestError(403, 'organization-required');
  return id;
}

function actorKeyOf(ctx) {
  if (isNonEmptyString(ctx.actorKey)) return ctx.actorKey;
  if (isNonEmptyString(ctx.member)) return ctx.member;
  if (isRecord(ctx.member)) {
    if (isNonEmptyString(ctx.member.id)) return ctx.member.id;
    if (isNonEmptyString(ctx.member.memberId)) return ctx.member.memberId;
  }
  if (isRecord(ctx.session) && isNonEmptyString(ctx.session.memberId)) {
    return ctx.session.memberId;
  }
  return '';
}

function nowOf(ctx) {
  if (typeof ctx.now === 'number' && Number.isFinite(ctx.now)) {
    return Math.trunc(ctx.now);
  }
  return Date.now();
}

function auditEvent(ctx, event, target, summary, groupId) {
  if (typeof ctx.audit === 'function') {
    ctx.audit(event, target, summary, groupId);
  }
}

function ensureSchema(db) {
  if (!db || typeof db.exec !== 'function') {
    throw new RequestError(500, 'database-unavailable');
  }
  db.exec(SCHEMA_SQL);
}

function dbRun(db, sql, ...params) {
  return db.prepare(sql).run(...params);
}

function dbOne(db, sql, ...params) {
  return db.prepare(sql).get(...params);
}

function dbAll(db, sql, ...params) {
  return db.prepare(sql).all(...params);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() !== '';
}

function isHex64(value) {
  return typeof value === 'string' && HEX_64.test(value);
}

function isHex32(value) {
  return typeof value === 'string' && HEX_32.test(value);
}

function compareStrings(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
