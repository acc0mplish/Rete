import assert from 'node:assert/strict';
import test from 'node:test';
import { createPolicyFreshnessDetailRoute } from './server/policy-freshness-route.mjs';

test('in-call binding and authorization changes do not expose prior detail', () => {
  for (const change of ['generation', 'suspension', 'site', 'policy', 'logout', 'role']) {
    const member = { id: 'admin' };
    const session = {
      principal: { id: member.id, role: 'admin' }, organization: { id: 'org' },
      scopeRevision: 'a'.repeat(64), permissions: { organization: true },
    };
    const device = {
      id: 'pc', site: { id: 'north' }, enrollment: { generation: 1 },
      policyEvidence: { terminal: { version: 7 } }, reportControl: { suspended: false },
      collectionOutage: null, recentReports: [{ sequence: 1 }],
    };
    let login = member;
    const auth = { member: () => login, sessionRevision: () => '1'.repeat(32) };
    const registry = {
      me: () => structuredClone(session),
      detail: () => ({ scopeRevision: session.scopeRevision, device: structuredClone(device) }),
    };
    const route = createPolicyFreshnessDetailRoute(auth, registry, {
      readIssued() {
        if (change === 'generation') device.enrollment.generation = 2;
        if (change === 'suspension') device.reportControl.suspended = true;
        if (change === 'site') device.site.id = 'south';
        if (change === 'policy') device.policyEvidence.terminal.version = 8;
        if (change === 'logout') login = null;
        if (change === 'role') session.principal.role = 'viewer';
        return null;
      },
    });
    const res = {
      setHeader() {},
      writeHead(status) { this.status = status; },
      end(body) { this.body = JSON.parse(body); },
    };
    route({ headersDistinct: { 'x-rete-policy-observation': ['1'] } }, res, member, registry.me(), device.id);
    assert.equal(res.body.policyFreshness, undefined, change);
    assert.equal(res.status, change === 'logout' ? 401 : change === 'role' ? 403 : 200);
    assert.deepEqual(res.body.device, res.status === 200 ? device : undefined);
  }
});
