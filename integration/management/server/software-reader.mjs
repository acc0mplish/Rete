import { createPatchPosture } from '../registry/patch-posture.mjs';
import { createSoftwareInventory } from '../registry/software-report.mjs';
import { softwareReportingAllowed } from '../registry/software-authorization.mjs';

export function createSoftwareReader(dependencies) {
  if (dependencies.syntheticSoftwarePreview !== true) return null;
  const productId = 'fixture-editor';
  const organizationScope = dependencies.softwarePreviewProfile?.organizationId;
  const consentRevision = dependencies.softwarePreviewProfile?.consentRevision;
  function allowsOrganization(id) {
    const profile = dependencies.softwarePreviewProfile;
    return dependencies.syntheticSoftwarePreview === true && profile?.mode === 'synthetic' &&
      typeof id === 'string' && id.length > 0 && id === organizationScope && profile.organizationId === id &&
      profile.consentRevision === consentRevision &&
      softwareReportingAllowed(profile) && profile.allowedProducts.has(productId);
  }
  if (!allowsOrganization(organizationScope)) return null;
  const organizationId = 'fixture-org';
  const groupId = 'fixture-group';
  const version = '1.2.0';
  const approvalRevision = 'fixture-baseline';
  const scopeRevision = 'fixture-scope';
  const selection = { organizationId, scopeRevision, approvalRevision };
  const deviceId = 'fixture-device';
  const generation = 1;
  const observedAt = Date.now();
  const device = {
    deviceId, organizationId, groupId, generation, bindingId: 'fixture-binding',
    management: 'managed', lifecycle: 'active', consentRevision,
    reportingEnabled: true, inventoryConsent: true, policy: 'allow', moduleDecision: 'Allow',
    allowedProducts: new Set([productId]),
  };
  const pending = { ...device, deviceId: 'fixture-pending', bindingId: 'fixture-pending-binding' };
  const fixture = id => ({ ...device, deviceId: id, bindingId: id + '-binding' });
  const rejected = fixture('fixture-rejected');
  const failed = fixture('fixture-failed');
  const excluded = { ...fixture('fixture-excluded'), groupId: 'fixture-outside' };
  const devices = new Map([device, pending, rejected, failed, excluded].map(row => [row.deviceId, row]));
  const adminKey = Symbol();
  const reporters = new Map();
  const groups = new Set([groupId]);
  const access = {
    actorId: 'fixture-admin', role: 'admin', permissions: { softwareRead: true },
    organizationId, groups, scopeRevision: 1,
  };
  const reporter = {
    deviceId, organizationId, generation, bindingId: device.bindingId,
    consentRevision: device.consentRevision, permissions: { softwareReport: true },
  };
  const auditByAction = new Map();
  const inventory = createSoftwareInventory({
    readDevice: id => devices.get(id),
    listDeviceIds: () => devices.keys(),
    resolveAdmin: key => key === adminKey ? access : null,
    resolveReporter: key => reporters.get(key),
    audit: event => {
      auditByAction.set(event.action, event);
      return true;
    },
  });
  for (const current of [device, rejected, failed]) {
    const key = Symbol();
    const { deviceId, bindingId } = current;
    reporters.set(key, { ...reporter, deviceId, bindingId });
    const installed = current === rejected ? 'invalid' : current === failed ? '1.1.0' : version;
    inventory.report(key, {
      sequence: 1,
      snapshot: {
        deviceId, generation, observedAt, software: [{ productId, version: installed }],
        os: 'linux', arch: 'x64', memoryBand: '8-to-16-gib',
      },
    });
  }
  const baseline = { productId, approvalRevision, approved: true, versions: [version] };
  const posture = createPatchPosture({
    scope: key => key === adminKey
      ? { admin: true, organizationId, revision: scopeRevision, allowed: groups } : null,
    lookupScoped: ({ deviceId: id, productId: selected, organizationId: org, allowed }) => {
      const current = devices.get(id);
      if (!current || current.organizationId !== org || !allowed.has(current.groupId)) return null;
      const { row } = inventory.readSoftwareInventory(adminKey, id);
      if (!row) return null;
      return {
        deviceId: id, organizationId: org, siteId: current.groupId, generation: current.generation,
        approvalRevision, baseline, allowedProducts: current.allowedProducts,
        allowed: softwareReportingAllowed(current) && current.allowedProducts.has(selected),
        // The posture validator distinguishes absent (null) from invalid evidence.
        snapshot: row.status === 'rejected' ? undefined : row.snapshot,
        evidence: current === failed ? {
          deviceId: id, generation, productId, version: '1.1.0', observedAt, approvalRevision,
          failure: 'verification-failed', recheckRequired: true, rebootDeferred: false, activity: 'unknown',
        } : null,
      };
    },
    now: () => observedAt,
    maxAgeMs: 1,
  });
  return {
    allowsOrganization,
    list: body => inventory.listSoftwareInventory(adminKey, body),
    detail: body => inventory.readSoftwareInventory(adminKey, body.deviceId),
    posture: body => posture(adminKey, { ...selection, deviceId: body.deviceId, productId: body.productId }),
  };
}
