import { createHash, X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseBatchDevice } from './registry/batch-device.mjs';
import { parseRetiredQuery } from './registry/retired.mjs';
import { validServiceAuditSummaryQuery } from './registry/service-audit-summary.mjs';
import { browserQueryRouteFor, createSoftwareReader, softwarePreviewSession } from './server/software-preview.mjs';
import { readIncidentDeliveries } from './server/incident-live.mjs';
import { createEnrollmentCodeLimiter, enrollmentCodeRoutes } from './server/enrollment-code.mjs';
import { enrollmentHoldRouteFor, requireCurrentSession } from './server/enrollment-hold-route.mjs';
import { readConfig, resolveUi, validId, validateConfig } from './server/config.mjs';
import { createPolicyFreshnessDetailRoute } from './server/policy-freshness-route.mjs';
import { DEVICE_AUDIT_PATH, deviceAuditBody } from './server/device-audit.mjs';
import { mobileReportBody } from './server/mobile-body.mjs';
import {
  assignmentBody, assignmentOperationId, BODY_LIMIT, decodeSiteId, enrollmentExceptionBody, enrollmentProofBody,
  enrollmentReviewBody, fail, fieldRecoveryBody, hasJsonType, headers, json,
  policyPreviewBody, preflightPreviewBody, readJson,
  rejectRequest, reportBody,
  reportControlBody, reportLeaseBody, reportReadinessBody, reportWatchBody, RequestError, serveStatic, siteReviewBody, target, teamBookBody,
  validClientQuery, validOperationId, watchBatchBody, watchRetryBody,
} from './server/http.mjs';
import { hasBody, relayRouteFor } from './server/relay-alerts-route.mjs';
import {
  hasServiceBearer, SERVICE_INVENTORY_PATH, SERVICE_POLICY_PATH, SERVICE_WATCHES_PATH,
  serviceInventoryRoute, servicePolicyRoute, serviceWatchesRoute,
} from './server/service-readers.mjs';
import { authorizedMember, TRUST_ROLLOUT_PATH, trustRolloutRoute } from './server/trust-rollout-route.mjs';
import { createOrganizationRecovery, mountOrganizationRecovery, parseOrganizationRecovery } from './server/organization-recovery.mjs';
import { createSupportPortals, createSupportRoutes, createSupportStaffCheck } from './server/ticket-routes.mjs';
import { openTicketStore } from './server/ticket-store.mjs';
import { CONSOLE_PATH, CONSOLE_TELEMETRY_PATH, openConsoleGateway } from './console/gateway.mjs';
import { startWebhookDelivery } from './console/webhook-delivery.mjs';
import { createAttentionReader } from './console/attention-reader.mjs';
import { ingestTelemetry } from './console/telemetry.mjs';
import { deviceConsent } from './console/connections.mjs';
import { devicePolicy } from './console/device-policy.mjs';

const API = '/api/management';

function validSoftwareText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value);
}

function validSoftwareReport(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 6) return false;
  const { id, generation, sequence, observedAt, consentRevision, products } = body;
  if (!validId(id) ||
      !Number.isSafeInteger(generation) || generation < 1 ||
      !Number.isSafeInteger(sequence) || sequence < 1 ||
      !Number.isSafeInteger(observedAt) || observedAt < 0 ||
      !Number.isSafeInteger(consentRevision) || consentRevision < 1 ||
      !Array.isArray(products) || products.length > 100) return false;
  const seen = new Set();
  for (const product of products) {
    if (!product || typeof product !== 'object' || Array.isArray(product) ||
        Object.keys(product).length !== 2 ||
        !validSoftwareText(product.productId) || !validSoftwareText(product.version) ||
        seen.has(product.productId)) return false;
    seen.add(product.productId);
  }
  return true;
}

async function softwareReportBody(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(400, 'invalid-report');
  }
  const body = await readJson(req, 16384, 'invalid-report');
  if (!validSoftwareReport(body)) throw new RequestError(400, 'invalid-report');
  return body;
}

function failMonitoring(res, error) {
  switch (error?.status) {
    case 400: return fail(res, 400, 'invalid-request');
    case 401: return fail(res, 401, 'unauthenticated');
    case 403: return fail(res, 403, 'forbidden');
    case 404: return fail(res, 404, 'not-found');
    case 409: return fail(res, 409, 'conflict');
    default: return fail(res, 503, 'unavailable');
  }
}

const REPORT_COMMANDS = new Map([
  [DEVICE_AUDIT_PATH, ['deviceAudit', 'invalid-audit', deviceAuditBody]],
  [`${API}/report-readiness`, ['reportReadiness', 'invalid-readiness', reportReadinessBody]],
  [`${API}/report-lease`, ['reportLease', 'invalid-report-lease', reportLeaseBody]],
  [`${API}/mobile-reports`, ['mobileReport', 'invalid-report', mobileReportBody]],
  [`${API}/software-reports`, ['softwareReport', 'invalid-report', softwareReportBody]],
]);
const ASSET_LOOKUP = `${API}/asset-lookup`;
const ASSET_BATCH = `${API}/asset-batch`;
const RECEIPTS = `${API}/assignment-receipts`;
const RECEIPT_DETAIL = `${RECEIPTS}/`;
const REPORT_CONTROLS = `${API}/report-controls/`;
const REPORT_WATCH_AUDIT = `${API}/report-watch-audit/`;
const WATCH_BATCHES = `${API}/report-watch-batches`;
const WATCH_BATCH_DETAIL = `${WATCH_BATCHES}/`;
const WATCH_BATCH_HISTORY = `${API}/report-watch-history`;
const BATCH_DEVICE = `${API}/batch-device`;
const SERVICE_AUDIT_SUMMARY = `${API}/service-audit-summary`;
const MEMBER_SCOPES = `${API}/member-scopes`;
const GROUP_READS = new Map([
  [`${API}/group-health`, 'groupHealth'],
  [`${API}/group-changes`, 'groupChanges'],
  [`${API}/group-recoveries`, 'groupRecoveries'],
  [`${API}/group-preflight`, 'groupPreflight'],
]);
const ADMIN_DEVICE_ROUTES = [
  [`${API}/report-watches/`, 'reportWatch', 'invalid-watch', reportWatchBody],
  [`${API}/enrollment-reviews/`, 'enrollmentReview', 'invalid-enrollment-review', enrollmentReviewBody],
  [`${API}/enrollment-proofs/`, 'enrollmentProof', 'invalid-enrollment-proof', enrollmentProofBody],
  [`${API}/enrollment-exceptions/`, 'enrollmentException', 'invalid-enrollment-exception', enrollmentExceptionBody],
  [`${API}/field-recoveries/`, 'fieldRecovery', 'invalid-field-recovery', fieldRecoveryBody],
];
const ENROLLMENT_AUDIT = `${API}/enrollment-audit`;
const ENROLLMENT_EXCEPTION_HISTORY = `${API}/enrollment-exception-history/`;
const SITE_REVIEWS = `${API}/site-reviews/`;
const SITE_REVIEW_QUEUE = `${API}/site-review-queue`;
const FIELD_RECOVERY_QUEUE = `${API}/field-recovery-queue`;
const AUTH_ROUTES = new Map([
  ['/auth/login', 'GET'],
  ['/auth/callback', 'GET'],
  ['/auth/logout', 'POST'],
]);
const TLS_OPTIONS = {
  maxHeaderSize: 8192,
  headersTimeout: 5000,
  requestTimeout: 10000,
  connectionsCheckingInterval: 1000,
  handshakeTimeout: 5000,
  keepAliveTimeout: 5000,
};

function handleFailure(res, error) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  if (error instanceof RequestError) return rejectRequest(res, error.status, error.code);
  switch (error?.status) {
    case 401: return fail(res, 401, 'unauthenticated');
    case 403: return fail(res, 403, 'forbidden');
    case 404: return fail(res, 404, 'not-found');
    case 400:
    case 409:
    case 429:
      if (typeof error.code === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(error.code)) {
        return fail(res, error.status, error.code);
      }
      break;
  }
  return fail(res, 503, 'unavailable');
}

function matchesHost(req, host) {
  return req.headersDistinct.host?.length === 1 && req.headers.host === host;
}

function listener(host, route) {
  return async (req, res) => {
    headers(res);
    if (!matchesHost(req, host)) {
      return rejectRequest(res, 403, 'forbidden');
    }
    const address = target(req);
    if (!address) return rejectRequest(res, 400, 'invalid-request');
    try {
      await route(req, res, address);
    } catch (error) {
      handleFailure(res, error);
    }
  };
}

const ONBOARDING_STAGES = new Set(['planned', 'awaiting', 'suspended']);
const ONBOARDING_COLLECTIONS = new Set(['all', 'outage', 'unflagged']);
const ONBOARDING_AGES = new Set(['all', 'day', 'unknown']);
const ONBOARDING_REVIEWS = new Set(['all', 'missing', 'pending', 'approved', 'revoked']);
const ONBOARDING_EXCEPTIONS = new Set(['all', 'none', 'blocked', 'ready', 'scheduled', 'mine']);
const ONBOARDING_REASONS = new Set(['identity', 'approval', 'network', 'installation', 'other']);
const ONBOARDING_OWNERSHIPS = new Set(['mine', 'others']);
const FIELD_RECOVERY_STATES = new Set(['all', 'none', 'pending', 'confirmed']);

function validAssetBatchQuery(params) {
  if (params.size < 1 || params.size > 20) return false;
  const devices = new Set();
  for (const [key, id] of params) {
    if (key !== 'device' || !validId(id) || devices.has(id)) return false;
    devices.add(id);
  }
  return true;
}

function validFieldRecoveryQuery(params) {
  const seen = new Set();
  for (const [key, value] of params) {
    if (!value || seen.has(key)) return false;
    if (key === 'q' ? !validId(value)
      : key === 'state' ? !FIELD_RECOVERY_STATES.has(value)
      : key !== 'site' && key !== 'cursor') return false;
    seen.add(key);
  }
  return true;
}

function validOnboardingQuery(params) {
  const seen = new Set();
  for (const [key, value] of params) {
    if (!value || seen.has(key)) return false;
    if (key === 'q' ? !validId(value)
      : key === 'stage' ? !ONBOARDING_STAGES.has(value)
      : key === 'collection' ? !ONBOARDING_COLLECTIONS.has(value)
      : key === 'age' ? !ONBOARDING_AGES.has(value)
      : key === 'review' ? !ONBOARDING_REVIEWS.has(value)
      : key === 'exception' ? !ONBOARDING_EXCEPTIONS.has(value)
      : key === 'reason' ? !ONBOARDING_REASONS.has(value)
      : key === 'ownership' ? !ONBOARDING_OWNERSHIPS.has(value)
      : key !== 'site' && key !== 'cursor') return false;
    seen.add(key);
  }
  const stage = params.get('stage');
  const exception = params.get('exception');
  if (seen.has('reason') && (exception === null || exception === 'none')) {
    return false;
  }
  if (seen.has('ownership') && (exception === null || exception === 'none' || exception === 'mine')) {
    return false;
  }
  if (seen.has('review') || seen.has('exception')) {
    return stage === 'planned' && seen.has('collection') && !seen.has('age');
  }
  return !seen.has('age') || (stage === 'awaiting' && seen.has('collection'));
}

function validReceiptQuery(params) {
  const seen = new Set();
  for (const [key, value] of params) {
    if (!value || seen.has(key)) return false;
    if (key === 'device' ? !validId(value)
      : key === 'operationId' ? !validOperationId(value)
      : key !== 'cursor') return false;
    seen.add(key);
  }
  return true;
}

async function watchBatchRoute(auth, registry, origin, req, res, path) {
  const start = path === WATCH_BATCHES;
  const operationId = start ? null : path.slice(WATCH_BATCH_DETAIL.length);
  const retry = start ? null : operationId.match(/^([^/]+)\/retries$/);
  const write = start || retry !== null;
  const attempts = req.headersDistinct['x-rete-watch-attempts'];
  const followUp = req.headersDistinct['x-rete-watch-follow-up'];
  const builds = req.headersDistinct['x-rete-watch-builds'];
  const links = req.headersDistinct['x-rete-watch-links'];
  const versions = req.headersDistinct['x-rete-watch-versions'];
  const selections = [attempts, followUp, builds, links, versions].filter(Boolean);
  const [selection] = selections;
  if (write ? req.method !== 'POST' : !validOperationId(operationId) ||
      (req.method !== 'GET' && !(req.method === 'POST' && selection !== undefined))) {
    return rejectRequest(res, 404, 'not-found');
  }
  let member = authorizedMember(auth, registry, req, true);
  if (req.url !== path || (!write && hasBody(req)) ||
      selections.length > 1 ||
      (selection && (req.method !== 'GET' || selection.length !== 1 || selection[0] !== '1'))) {
    return rejectRequest(res, 400, 'invalid-watch-batch');
  }
  if (versions) return json(res, 200, registry.watchBatch(member, operationId, false, false, false, false, true));
  if (links) return json(res, 200, registry.watchBatch(member, operationId, false, false, false, true));
  if (builds) return json(res, 200, registry.watchBatch(member, operationId, false, false, true));
  if (followUp) return json(res, 200, registry.watchBatch(member, operationId, false, true));
  if (attempts) return json(res, 200, registry.watchBatch(member, operationId, true));
  if (!write) return json(res, 200, registry.watchBatch(member, operationId));

  const origins = req.headersDistinct.origin;
  if (origins?.length !== 1 || origins[0] !== origin) return rejectRequest(res, 403, 'forbidden');
  let body;
  try {
    body = await (retry ? watchRetryBody(req, retry[1]) : watchBatchBody(req));
  } finally {
    member = authorizedMember(auth, registry, req, true);
  }
  return json(res, 200, retry
    ? registry.retryWatchBatch(member, retry[1], body)
    : registry.startWatchBatch(member, body));
}

function existingAdmin(session) {
  return session?.principal?.role === 'admin' && session?.permissions?.organization === true;
}

function hasReportsGrant(grants) {
  return Array.isArray(grants) && grants.includes('reports');
}

function dutyAllows(path, method, role, grants, admin) {
  if (role !== 'employee' && role !== 'delegate') return true;
  if (admin) return true;
  if (path === `${API}/me` || path === CONSOLE_PATH) return true;
  if (role !== 'delegate' || method !== 'GET' || !hasReportsGrant(grants)) return false;
  const clients = `${API}/clients`;
  if (path === clients) return true;
  return path.startsWith(`${clients}/`) && validId(path.slice(clients.length + 1));
}

function dutyAllowsRoute(path, method, session) {
  return dutyAllows(path, method, session?.duty?.role, session?.duty?.grants, existingAdmin(session));
}

function dutyAllowsAuthority(path, method, authority) {
  return dutyAllows(path, method, authority?.role, authority?.grants, authority?.role === 'admin');
}

function browserRoutes(auth, registry, ui, origin, serviceRoutes, enrollmentLimit, softwareReader, detailRoute,
  consoleGateway) {
  const enrollmentCodes = enrollmentCodeRoutes(registry, origin, enrollmentLimit,
    req => authorizedMember(auth, registry, req, true), auth);
  return async (req, res, { path, params }) => {
    if (REPORT_COMMANDS.has(path)) return rejectRequest(res, 404, 'not-found');
    let guardRead = false;
    let guardMember = null;
    let guardSession = null;
    const managementPath = path === API || path.startsWith(`${API}/`);
    if (managementPath && !serviceRoutes.has(path) && hasServiceBearer(req)) {
      return rejectRequest(res, 401, 'unauthenticated');
    }
    const dutyRestricted = managementPath && req.method !== 'OPTIONS' &&
      path !== `${API}/me` && path !== CONSOLE_PATH && !serviceRoutes.has(path);
    if (dutyRestricted) {
      guardRead = true;
      guardMember = auth.member(req);
      if (guardMember) {
        if (typeof registry.consoleAuthority === 'function') {
          if (!dutyAllowsAuthority(path, req.method, registry.consoleAuthority(guardMember))) {
            return fail(res, 403, 'forbidden');
          }
        } else if (typeof registry.me === 'function') {
          guardSession = registry.me(guardMember);
          if (!dutyAllowsRoute(path, req.method, guardSession)) {
            return fail(res, 403, 'forbidden');
          }
        }
      }
    }
    if (path === CONSOLE_PATH) return consoleGateway.route(req, res);
    const enrollmentRoute = enrollmentCodes(path);
    if (enrollmentRoute) return enrollmentRoute(req, res);
    const queryRoute = browserQueryRouteFor(path);
    if (queryRoute) return queryRoute(auth, registry, origin, req, res, path, softwareReader);
    const serviceRoute = serviceRoutes.get(path);
    if (serviceRoute) return serviceRoute(req, res, params);
    if (path === TRUST_ROLLOUT_PATH) {
      return trustRolloutRoute(registry, () => authorizedMember(auth, registry, req, true), req, res, params);
    }
    const holdRoute = enrollmentHoldRouteFor(path);
    if (holdRoute) return holdRoute(registry, () => authorizedMember(auth, registry, req, true),
      req, res, origin, auth);
    const relayRoute = relayRouteFor(path);
    if (relayRoute) return relayRoute(registry, () => authorizedMember(auth, registry, req, true),
      req, res, path, params, origin);
    if (path === `${API}/rooms`) {
      if (req.method !== 'POST') return rejectRequest(res, 404, 'not-found');
      const origins = req.headersDistinct.origin;
      if (origins?.length !== 1 || origins[0] !== origin) return rejectRequest(res, 403, 'forbidden');
      authorizedMember(auth, registry, req);
      if (req.url !== path) return rejectRequest(res, 400, 'invalid-room');
      if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
        return rejectRequest(res, 400, 'invalid-room');
      }
      let member;
      let body;
      try {
        body = await readJson(req, BODY_LIMIT, 'invalid-room');
      } finally {
        member = authorizedMember(auth, registry, req);
      }
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          Object.keys(body).length < 1 || Object.keys(body).length > 4) {
        return rejectRequest(res, 400, 'invalid-room');
      }
      return json(res, 200, registry.rooms(member, body));
    }
    if (path === `${API}/my-logins`) {
      if (req.method !== 'GET' && req.method !== 'POST') return rejectRequest(res, 404, 'not-found');
      const member = authorizedMember(auth, registry, req);
      const write = req.method === 'POST';
      const revisions = req.headersDistinct['x-rete-logins-revision'];
      if (req.url !== path || hasBody(req) ||
          (write ? revisions?.length !== 1 || !/^[0-9a-f]{64}$/.test(revisions[0]) : revisions !== undefined)) {
        return rejectRequest(res, 400, 'invalid-query');
      }
      const origins = req.headersDistinct.origin;
      if (write && (origins?.length !== 1 || origins[0] !== origin)) {
        return rejectRequest(res, 403, 'forbidden');
      }
      const result = auth.myLogins(req, write ? revisions[0] : null,
        (action, count) => registry.auditConsoleLogin(member, action, count));
      return json(res, 200, { scopeRevision: req.headersDistinct['x-rete-scope-revision'][0], ...result });
    }
    if (path === `${API}/incident-deliveries`) {
      if (req.method !== 'GET') return rejectRequest(res, 404, 'not-found');
      const member = authorizedMember(auth, registry, req, true);
      if (req.url !== path || hasBody(req)) return rejectRequest(res, 400, 'invalid-query');
      try {
        const result = await readIncidentDeliveries(registry.me(member));
        if (result == null) return fail(res, 404, 'not-found');
        return json(res, 200, result);
      } catch (error) {
        return failMonitoring(res, error);
      }
    }
    if (path === `${API}/software-live`) {
      if (req.method !== 'GET') return rejectRequest(res, 404, 'not-found');
      const member = authorizedMember(auth, registry, req, true);
      if (req.url !== path || hasBody(req)) return rejectRequest(res, 400, 'invalid-query');
      try {
        const result = registry.softwareLive(member);
        if (result == null) return fail(res, 404, 'not-found');
        return json(res, 200, result);
      } catch (error) {
        return failMonitoring(res, error);
      }
    }
    if (path === `${API}/team-book` && (req.method === 'GET' || req.method === 'POST')) {
      const write = req.method === 'POST';
      const member = authorizedMember(auth, registry, req, write);
      const coverage = req.headersDistinct['x-rete-team-coverage'];
      if (req.url !== path || (!write && hasBody(req)) ||
          (coverage && (write || coverage.length !== 1 || coverage[0] !== '1'))) {
        return rejectRequest(res, 400, 'invalid-query');
      }
      if (!write) return json(res, 200, coverage
        ? registry.teamBook(member, undefined, true)
        : registry.teamBook(member));
      const origins = req.headersDistinct.origin;
      if (origins?.length !== 1 || origins[0] !== origin) return rejectRequest(res, 403, 'forbidden');
      const body = await teamBookBody(req);
      const confirmed = authorizedMember(auth, registry, req, true);
      return json(res, 200, registry.teamBook(confirmed, body));
    }
    if (path === MEMBER_SCOPES && req.method === 'GET') {
      const member = authorizedMember(auth, registry, req, true);
      const coverage = req.headersDistinct['x-rete-share-coverage'];
      if (hasBody(req) || (coverage && (coverage.length !== 1 || coverage[0] !== '1' || !params.has('grant')))) {
        return rejectRequest(res, 400, 'invalid-query');
      }
      return json(res, 200, coverage
        ? registry.memberScopes(member, params, true)
        : registry.memberScopes(member, params));
    }
    if (path === `${API}/team-directory`) {
      if (req.method !== 'GET' && req.method !== 'POST') return rejectRequest(res, 404, 'not-found');
      const write = req.method === 'POST';
      const member = authorizedMember(auth, registry, req, true);
      const revision = req.headersDistinct['x-rete-scope-revision'];
      if (revision?.length !== 1 || revision[0] !== registry.me(member).scopeRevision) {
        return fail(res, 403, 'forbidden');
      }
      if (req.url !== path || (!write && hasBody(req))) {
        return rejectRequest(res, 400, write ? 'invalid-team-directory' : 'invalid-query');
      }
      if (!write) return json(res, 200, registry.teamDirectory(member));
      const origins = req.headersDistinct.origin;
      if (origins?.length !== 1 || origins[0] !== origin) return rejectRequest(res, 403, 'forbidden');
      if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
        return rejectRequest(res, 415, 'unsupported-media-type');
      }
      requireCurrentSession(auth, req);
      let body;
      let current;
      try {
        body = await readJson(req, BODY_LIMIT, 'invalid-team-directory', 3);
      } finally {
        current = authorizedMember(auth, registry, req, true);
        requireCurrentSession(auth, req);
      }
      return json(res, 200, registry.teamDirectory(current, body));
    }
    if (path === `${API}/team-book-audit`) {
      if (req.method !== 'GET') return rejectRequest(res, 404, 'not-found');
      const member = authorizedMember(auth, registry, req, true);
      if (hasBody(req)) return rejectRequest(res, 400, 'invalid-query');
      return json(res, 200, registry.teamBookAudit(member, params));
    }
    if (path === WATCH_BATCHES || path.startsWith(WATCH_BATCH_DETAIL)) {
      return watchBatchRoute(auth, registry, origin, req, res, path);
    }
    if (path === WATCH_BATCH_HISTORY && req.method === 'GET') {
      const member = authorizedMember(auth, registry, req, true);
      if (hasBody(req)) return rejectRequest(res, 400, 'invalid-query');
      return json(res, 200, registry.watchBatchHistory(member, params));
    }
    if (path === BATCH_DEVICE && req.method === 'GET') {
      const member = authorizedMember(auth, registry, req, true);
      if (hasBody(req)) return rejectRequest(res, 400, 'invalid-query');
      parseBatchDevice(params);
      return json(res, 200, registry.batchDevice(member, params));
    }
    if (path === SERVICE_AUDIT_SUMMARY && req.method === 'GET') {
      const member = authorizedMember(auth, registry, req, true);
      if (hasBody(req) || !validServiceAuditSummaryQuery(params)) return rejectRequest(res, 400, 'invalid-query');
      return json(res, 200, registry.serviceAuditSummary(member, params));
    }
    const groupRead = GROUP_READS.get(path);
    if (groupRead && req.method === 'GET') {
      const member = authorizedMember(auth, registry, req, true);
      if (hasBody(req)) return rejectRequest(res, 400, 'invalid-query');
      return json(res, 200, registry[groupRead](member, params));
    }
    if (path.startsWith(REPORT_WATCH_AUDIT)) {
      const id = path.slice(REPORT_WATCH_AUDIT.length);
      if (req.method !== 'GET' || !validId(id)) return rejectRequest(res, 404, 'not-found');
      const member = authorizedMember(auth, registry, req, true);
      if (hasBody(req)) return rejectRequest(res, 400, 'invalid-request');
      return json(res, 200, registry.reportWatchAudit(member, id, params));
    }
    if (path.startsWith(ENROLLMENT_EXCEPTION_HISTORY)) {
      const id = path.slice(ENROLLMENT_EXCEPTION_HISTORY.length);
      if (req.method !== 'GET' || !validId(id)) return rejectRequest(res, 404, 'not-found');
      const member = authorizedMember(auth, registry, req, true);
      if (req.url !== path || hasBody(req)) return rejectRequest(res, 400, 'invalid-query');
      return json(res, 200, registry.enrollmentExceptionHistory(member, id));
    }
    const deviceRoute = ADMIN_DEVICE_ROUTES.find(([prefix]) => path.startsWith(prefix));
    if (deviceRoute && (req.method === 'GET' || req.method === 'POST')) {
      const [prefix, operation, invalid, readCommand] = deviceRoute;
      const id = path.slice(prefix.length);
      if (!validId(id)) return rejectRequest(res, 404, 'not-found');
      const member = authorizedMember(auth, registry, req, true);
      if (req.url !== path) return rejectRequest(res, 400, invalid);
      const attempts = operation === 'reportWatch' && req.headersDistinct['x-rete-watch-attempts'];
      if (attempts && (req.method !== 'GET' || attempts.length !== 1 || attempts[0] !== '1')) {
        return rejectRequest(res, 400, invalid);
      }
      if (req.method === 'GET') {
        if (hasBody(req)) return rejectRequest(res, 400, invalid);
        if (attempts) return json(res, 200, registry.reportWatch(member, id, undefined, true));
        return json(res, 200, registry[operation](member, id));
      }
      const origins = req.headersDistinct.origin;
      if (origins?.length !== 1 || origins[0] !== origin) return rejectRequest(res, 403, 'forbidden');
      const sessionBound = operation === 'enrollmentReview' || operation === 'enrollmentProof';
      if (sessionBound) requireCurrentSession(auth, req);
      let body;
      let currentMember;
      try {
        body = await readCommand(req);
      } finally {
        if (sessionBound) {
          currentMember = authorizedMember(auth, registry, req, true);
          requireCurrentSession(auth, req);
        }
      }
      currentMember ??= authorizedMember(auth, registry, req, true);
      return json(res, 200, registry[operation](currentMember, id, body));
    }
    if (req.method === 'POST' && path.startsWith(REPORT_CONTROLS)) {
      if (req.url !== path) return rejectRequest(res, 400, 'invalid-control');
      const id = path.slice(REPORT_CONTROLS.length);
      if (!validId(id)) return rejectRequest(res, 404, 'not-found');
      const origins = req.headersDistinct.origin;
      if (origins?.length !== 1 || origins[0] !== origin) return rejectRequest(res, 403, 'forbidden');
      authorizedMember(auth, registry, req, true);
      const body = await reportControlBody(req);
      const member = authorizedMember(auth, registry, req, true);
      return json(res, 200, registry.controlReport(member, id, body));
    }
    if (path === SITE_REVIEW_QUEUE && req.method === 'GET') {
      const member = authorizedMember(auth, registry, req, true);
      if (req.url !== path || hasBody(req)) return rejectRequest(res, 400, 'invalid-query');
      const changes = req.headersDistinct['x-rete-queue-changes'];
      const escalation = req.headersDistinct['x-rete-queue-escalation'];
      if (changes !== undefined && (changes.length !== 1 || changes[0] !== '1')) {
        return rejectRequest(res, 400, 'invalid-query');
      }
      if (escalation !== undefined) {
        if (!changes || escalation.length !== 1 || escalation[0] !== '1') {
          return rejectRequest(res, 400, 'invalid-query');
        }
        return json(res, 200, registry.siteReviewQueue(member, params, true, true));
      }
      return json(res, 200, changes
        ? registry.siteReviewQueue(member, params, true)
        : registry.siteReviewQueue(member, params));
    }
    if (path.startsWith(SITE_REVIEWS) && (req.method === 'GET' || req.method === 'POST')) {
      if (req.url !== path) return rejectRequest(res, 400, 'invalid-query');
      const siteId = decodeSiteId(path.slice(SITE_REVIEWS.length));
      if (siteId === null) return rejectRequest(res, 404, 'not-found');
      const history = req.headersDistinct['x-rete-review-history'];
      if (history !== undefined && (history.length !== 1 || history[0] !== '1')) {
        return rejectRequest(res, 400, 'invalid-query');
      }
      if (req.method === 'GET') {
        if (hasBody(req)) return rejectRequest(res, 400, 'invalid-request');
        const member = authorizedMember(auth, registry, req, true);
        return json(res, 200, history ? registry.siteReview(member, siteId, true) : registry.siteReview(member, siteId));
      }
      const origins = req.headersDistinct.origin;
      if (origins?.length !== 1 || origins[0] !== origin) return rejectRequest(res, 403, 'forbidden');
      authorizedMember(auth, registry, req, true);
      const body = await siteReviewBody(req);
      const member = authorizedMember(auth, registry, req, true);
      return json(res, 200, history
        ? registry.reviewSite(member, siteId, body, true)
        : registry.reviewSite(member, siteId, body));
    }
    if (req.method === 'POST' && path === `${API}/preflight-preview`) {
      const origins = req.headersDistinct.origin;
      if (origins?.length !== 1 || origins[0] !== origin) return rejectRequest(res, 403, 'forbidden');
      let member = authorizedMember(auth, registry, req, true);
      if (req.url !== path) return rejectRequest(res, 400, 'invalid-preflight-preview');
      const evidence = req.headersDistinct['x-rete-version-evidence'];
      if (evidence !== undefined && (evidence.length !== 1 || evidence[0] !== '1')) {
        return rejectRequest(res, 400, 'invalid-preflight-preview');
      }
      let body;
      try {
        body = await preflightPreviewBody(req);
      } finally {
        member = authorizedMember(auth, registry, req, true);
      }
      let preview;
      try {
        preview = evidence
          ? registry.previewPreflight(member, body, true)
          : registry.previewPreflight(member, body);
      } catch (error) {
        if ([401, 403, 404].includes(error?.status) ||
            (error?.status === 400 && error.code === 'invalid-preflight-preview') ||
            (error?.status === 409 && error.code === 'stale-preflight-preview')) throw error;
        return fail(res, 503, 'unavailable');
      }
      return json(res, 200, preview);
    }
    if (req.method === 'POST' && path === `${API}/policy-preview`) {
      const origins = req.headersDistinct.origin;
      if (origins?.length !== 1 || origins[0] !== origin) return rejectRequest(res, 403, 'forbidden');
      authorizedMember(auth, registry, req, true);
      if (req.url !== path) return rejectRequest(res, 400, 'invalid-preview');
      const observation = req.headersDistinct['x-rete-policy-observation'];
      if (observation !== undefined && (observation.length !== 1 || observation[0] !== '1')) {
        return rejectRequest(res, 400, 'invalid-preview');
      }
      const body = await policyPreviewBody(req);
      const member = authorizedMember(auth, registry, req, true);
      return json(res, 200, observation
        ? registry.previewPolicy(member, body, true)
        : registry.previewPolicy(member, body));
    }
    if (req.method === 'POST' && [`${API}/assignments`, `${API}/group-impact`].includes(path)) {
      if (params.size || req.url !== path) return rejectRequest(res, 400, 'invalid-assignment');
      const impact = path === `${API}/group-impact`;
      const shareImpact = req.headersDistinct['x-rete-team-book-impact'];
      if (shareImpact !== undefined && (!impact || shareImpact.length !== 1 || shareImpact[0] !== '1')) {
        return rejectRequest(res, 400, 'invalid-assignment');
      }
      const origins = req.headersDistinct.origin;
      if (origins?.length !== 1 || origins[0] !== origin) return rejectRequest(res, 403, 'forbidden');
      authorizedMember(auth, registry, req, true);
      const operationId = impact ? undefined : assignmentOperationId(req);
      const body = await assignmentBody(req);
      const member = authorizedMember(auth, registry, req, true);
      if (impact) return json(res, 200, shareImpact
        ? registry.groupImpact(member, body, true)
        : registry.groupImpact(member, body));
      return json(res, 200, registry.assign(member, body, operationId));
    }
    if (path === ENROLLMENT_AUDIT && req.method === 'GET') {
      const member = authorizedMember(auth, registry, req, true);
      if (hasBody(req)) return rejectRequest(res, 400, 'invalid-request');
      return json(res, 200, registry.enrollmentAudit(member, params));
    }
    if (path === FIELD_RECOVERY_QUEUE) {
      if (req.method !== 'GET') return rejectRequest(res, 404, 'not-found');
      const member = authorizedMember(auth, registry, req, true);
      if (hasBody(req)) return rejectRequest(res, 400, 'invalid-request');
      if (!validFieldRecoveryQuery(params)) return fail(res, 400, 'invalid-query');
      return json(res, 200, registry.fieldRecoveryQueue(member, params));
    }
    if (path === `${API}/onboarding` && req.method === 'GET') {
      const member = authorizedMember(auth, registry, req, true);
      if (hasBody(req)) return rejectRequest(res, 400, 'invalid-request');
      if (!validOnboardingQuery(params)) return fail(res, 400, 'invalid-query');
      return json(res, 200, registry.onboarding(member, params));
    }
    if (path === ASSET_BATCH && req.method === 'GET') {
      const member = authorizedMember(auth, registry, req, true);
      if (hasBody(req) || !validAssetBatchQuery(params)) return rejectRequest(res, 400, 'invalid-query');
      const firstReceipt = req.headersDistinct['x-rete-first-receipt'];
      if (firstReceipt !== undefined) {
        if (firstReceipt.length !== 1 || firstReceipt[0] !== '1') return fail(res, 400, 'invalid-query');
        return json(res, 200, registry.assetBatch(member, params, true));
      }
      return json(res, 200, registry.assetBatch(member, params));
    }
    if (hasBody(req)) return rejectRequest(res, 400, 'invalid-request');
    if (path === '/auth/fresh' && req.method === 'GET') {
      if ((req.url !== path && req.url !== '/auth/fresh?returnTo=approval') || hasBody(req)) {
        return rejectRequest(res, 400, 'invalid-request');
      }
      if (typeof auth.loginFresh !== 'function') return fail(res, 503, 'unavailable');
      if (await auth.loginFresh(req, res)) return;
      if (res.writableEnded || res.destroyed) return;
      return fail(res, 404, 'not-found');
    }
    if (AUTH_ROUTES.get(path) === req.method) {
      try {
        if (await auth.handle(req, res)) return;
      } catch (error) {
        if (res.headersSent) return res.destroy();
        if (path === '/auth/callback') {
          return error?.status === 403 ? fail(res, 403, 'no-membership') : fail(res, 400, 'oauth-error');
        }
        throw error;
      }
      return fail(res, 404, 'not-found');
    }
    if (req.method !== 'GET') return fail(res, 404, 'not-found');
    if (path === '/' || path.startsWith('/assets/')) return serveStatic(path, ui, res);
    if (path === ASSET_LOOKUP) {
      const member = authorizedMember(auth, registry, req, true);
      return json(res, 200, registry.assetLookup(member, params));
    }
    if (path === `${API}/retired`) {
      const member = authorizedMember(auth, registry, req, true);
      parseRetiredQuery(params);
      return json(res, 200, registry.retired(member, params));
    }
    if (path === RECEIPTS) {
      const member = authorizedMember(auth, registry, req, true);
      if (!validReceiptQuery(params)) return fail(res, 400, 'invalid-query');
      return json(res, 200, registry.receipts(member, params));
    }
    if (path.startsWith(RECEIPT_DETAIL)) {
      const operationId = path.slice(RECEIPT_DETAIL.length);
      if (!validOperationId(operationId) || req.url !== path) return fail(res, 404, 'not-found');
      const member = authorizedMember(auth, registry, req, true);
      return json(res, 200, registry.receipt(member, operationId));
    }

    const clients = `${API}/clients`;
    const me = path === `${API}/me`;
    const list = path === clients;
    const id = path.startsWith(clients + '/') ? path.slice(clients.length + 1) : null;
    if (!me && !list && !validId(id)) return fail(res, 404, 'not-found');

    const member = guardRead ? guardMember : auth.member(req);
    if (!member) return fail(res, 401, 'unauthenticated');
    const session = guardSession ?? registry.me(member);
    if (me) {
      const revision = auth.sessionRevision?.(req);
      if (auth.sessionRemainingMs !== undefined) {
        const remainingMs = auth.sessionRemainingMs(req);
        if (remainingMs === null) return fail(res, 401, 'unauthenticated');
        res.setHeader('X-Rete-Session-Remaining-Ms', String(remainingMs));
      }
      if (revision != null) res.setHeader('X-Rete-Session-Revision', revision);
      return json(res, 200, softwarePreviewSession(softwareReader, req, member, session, revision));
    }
    const revision = req.headersDistinct['x-rete-scope-revision'];
    if (revision?.length !== 1 || revision[0] !== session.scopeRevision) {
      return fail(res, 403, 'forbidden');
    }
    if (!list) return detailRoute(req, res, member, session, id);
    if (!validClientQuery(params)) return fail(res, 400, 'invalid-query');
    return json(res, 200, registry.list(member, params));
  };
}

async function consoleTrustedRoute(consoleGateway, registry, config, req, res, expectedPath, trustedHandler) {
  if (req.method !== 'POST') return rejectRequest(res, 404, 'not-found');
  if (req.url !== expectedPath) return rejectRequest(res, 400, 'invalid-report');
  const { cookie, origin, authorization } = req.headersDistinct;
  if (cookie || origin || authorization) return rejectRequest(res, 403, 'forbidden');
  const certificate = req.socket.getPeerCertificate();
  if (!req.socket.authorized || !certificate?.raw) {
    return rejectRequest(res, 403, 'forbidden');
  }
  const fingerprint = createHash('sha256').update(certificate.raw).digest('hex');
  if (!hasJsonType(req)) throw new RequestError(400, 'invalid-report');
  const body = await readJson(req, 16 * 1024, 'invalid-report');
  const commitTerminal = trustedHandler === deviceConsent;
  const result = consoleGateway.runTransaction(({ db, now }) => {
    const environment = {
      db,
      registry,
      config,
      now,
      audit: consoleGateway.trustedAudit(db, config, fingerprint, now),
    };
    return trustedHandler(environment, body, fingerprint);
  }, commitTerminal ? { commitTerminal: true } : undefined);
  return json(res, 200, result === undefined ? {} : result);
}

function reportRoutes(registry, syntheticDeviceAudits, consoleGateway, config) {
  const consentPath = `${API}/console/consent`;
  const policyPath = `${API}/console/policy`;
  return async (req, res, { path, params }) => {
    if (path === CONSOLE_TELEMETRY_PATH) {
      return consoleTrustedRoute(consoleGateway, registry, config, req, res, CONSOLE_TELEMETRY_PATH, ingestTelemetry);
    }
    if (path === consentPath) {
      return consoleTrustedRoute(consoleGateway, registry, config, req, res, consentPath, deviceConsent);
    }
    if (path === policyPath) {
      return consoleTrustedRoute(consoleGateway, registry, config, req, res, policyPath, devicePolicy);
    }
    if (path === DEVICE_AUDIT_PATH && !syntheticDeviceAudits) {
      return rejectRequest(res, 404, 'not-found');
    }
    const command = REPORT_COMMANDS.get(path);
    if (req.method !== 'POST' || (!command && path !== `${API}/reports`)) {
      return rejectRequest(res, 404, 'not-found');
    }
    if (command) {
      if (req.url !== path) return rejectRequest(res, 400, command[1]);
    } else if (params.size) {
      return rejectRequest(res, 400, 'invalid-report');
    }
    const { cookie, origin, authorization } = req.headersDistinct;
    if (cookie || origin || authorization) return rejectRequest(res, 403, 'forbidden');
    const certificate = req.socket.getPeerCertificate();
    if (!req.socket.authorized || !certificate?.raw) {
      return rejectRequest(res, 403, 'forbidden');
    }
    const fingerprint = createHash('sha256').update(certificate.raw).digest('hex');
    if (command) {
      const [operation, , readCommand] = command;
      return json(res, 200, registry[operation](fingerprint, await readCommand(req)));
    }
    const body = await reportBody(req);
    const certificateExpiresAt = new X509Certificate(certificate.raw).validToDate.toISOString();
    return json(res, 200, registry.report(fingerprint, body, certificateExpiresAt));
  };
}

function bind(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
}

async function stop(server) {
  if (!server?.listening) return;
  await new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

function webhookDeliveryRequired(config) {
  const configured = process.env.RETE_CONSOLE_WEBHOOKS_JSON;
  if (typeof configured === 'string' && configured.trim() !== '') return true;
  if (config.db === ':memory:') return false;
  const filename = `${config.db}.console.sqlite`;
  if (!existsSync(filename)) return false;
  let database;
  try {
    database = new DatabaseSync(filename, { readOnly: true });
    const pending = database.prepare(`
      SELECT 1 AS pending FROM console_webhook_deliveries
      WHERE organization_id = ? AND status IN ('queued', 'delivering')
      LIMIT 1
    `).get(config.organization?.id);
    return pending !== undefined;
  } catch {
    return false;
  } finally {
    try {
      database?.close();
    } catch {
      // Read-only backlog inspection must not affect startup.
    }
  }
}

// Keep aligned with the constant report(...) categories in console/webhook-delivery.mjs.
const WEBHOOK_ERROR_CATEGORIES = new Set([
  'claim_failed', 'handlers_unavailable', 'loop_error', 'settle_failed', 'unknown',
]);
const WEBHOOK_WARNING_WINDOW_MS = 60_000;
let webhookWarningWindowStart = -Infinity;

function reportWebhookDeliveryError(category) {
  const time = Date.now();
  if (time - webhookWarningWindowStart < WEBHOOK_WARNING_WINDOW_MS) return;
  webhookWarningWindowStart = time;
  const key = typeof category === 'string' ? category.toLowerCase() : '';
  const safe = WEBHOOK_ERROR_CATEGORIES.has(key) ? key : 'unknown';
  process.emitWarning(`Console webhook delivery transport error (${safe})`, {
    code: 'RETE_WEBHOOK_DELIVERY_ERROR',
    type: 'Warning',
  });
}

export async function startServer(config, dependencies = {}) {
  const syntheticDeviceAudits = dependencies.syntheticDeviceAudits === true;
  let consoleGateway;
  const registryDependencies = Object.hasOwn(dependencies, 'trustCheckpointProvider')
    ? { trustCheckpointProvider: dependencies.trustCheckpointProvider } : {};
  const { browserPort, browserHost, reportHost, trustRollout } = validateConfig(config);
  if (Object.hasOwn(dependencies, 'consoleAttention')) {
    registryDependencies.consoleAttention = dependencies.consoleAttention;
  } else {
    const readAttention = createAttentionReader({
      organizationId: config.organization.id,
      withDatabase: read => consoleGateway?.withDatabase(read) ?? null,
    });
    registryDependencies.consoleAttention = query => readAttention(query);
  }
  const organizationRecovery = parseOrganizationRecovery(config, dependencies);
  config = {
    ...config,
    ...(trustRollout === undefined && organizationRecovery === null
      ? {} : { ...(trustRollout === undefined ? {} : { trustRollout }), organization: { ...config.organization } }),
    oidc: {
      ...config.oidc,
      ...(Object.hasOwn(config.oidc, 'requireAdminMfa') ? { requireAdminMfa: config.oidc.requireAdminMfa } : {}),
    },
    members: config.members.map(member => ({ ...member, sites: [...member.sites] })),
    sites: config.sites.map(site => ({ ...site })),
  };
  const supportSite = process.env.RETE_SUPPORT_SITE || null;
  const supportPublicDir = supportSite !== null && process.env.RETE_SUPPORT_PUBLIC_DIR
    ? process.env.RETE_SUPPORT_PUBLIC_DIR : null;
  if (supportSite !== null && !config.sites.some(site => site?.id === supportSite)) {
    throw new Error('Invalid support site');
  }
  const supportMembers = supportSite === null ? null : new Set(
    config.members
      .filter(member => member.admin === true || member.isAdmin === true || member.permissions?.admin === true ||
        (Array.isArray(member.roles) ? member.roles : [member.role]).some(role => role === 'admin' || role === 'administrator') ||
        member.sites.includes(supportSite))
      .map(member => member.id));
  const serviceReaders = Object.freeze((config.serviceReaders ?? []).map(reader => Object.freeze({ ...reader })));
  const memberTeams = config.memberTeams?.map(({ id, label, memberIds }) => ({ id, label, memberIds: [...memberIds] }));
  const [cert, key, ca, ui] = await Promise.all([
    readFile(config.tls.cert), readFile(config.tls.key), readFile(config.tls.deviceCa), resolveUi(config.ui),
  ]);
  const certificate = new X509Certificate(cert);
  if (!certificate.checkHost('console.localhost', { subject: 'never', wildcards: false }) ||
      !certificate.checkIP('127.0.0.1')) {
    throw new Error('Invalid server certificate names');
  }
  if (!new X509Certificate(ca).ca) throw new Error('Invalid device CA');

  const createRegistry = dependencies.createRegistry ?? (await import('./registry.mjs')).createRegistry;
  let auth;
  if (organizationRecovery === null) {
    const createAuth = dependencies.createAuth ?? (await import('./auth.mjs')).createAuth;
    auth = await createAuth(config);
  }
  let registry;
  let handleRecovery;
  let enrollmentLimit;
  let ticketStore;
  let ticketRoutes = null;
  let webhookDelivery = null;
  let ready = false;
  let browser;
  let report;
  async function close() {
    ready = false;
    try {
      await Promise.all([stop(browser), stop(report)]);
    } finally {
      try {
        enrollmentLimit?.close();
      } finally {
        try {
          await webhookDelivery?.close();
        } finally {
          try {
            ticketStore?.close();
          } finally {
            try {
              consoleGateway?.close();
            } finally {
              registry?.close();
            }
          }
        }
      }
    }
  }
  try {
    browser = createServer({ ...TLS_OPTIONS, cert, key, requestCert: false });
    report = createServer({ ...TLS_OPTIONS, cert, key, ca, requestCert: true, rejectUnauthorized: true });
    for (const [server, host] of [[browser, browserHost], [report, reportHost]]) {
      // Keep every credential header within the byte limit, even after 1000 fields.
      server.maxHeadersCount = 0;
      server.timeout = 10000;
      server.on('connection', socket => {
        if (!ready) socket.destroy();
      });
      const rejectExpectation = (req, res) => {
        headers(res);
        if (!matchesHost(req, host)) return rejectRequest(res, 403, 'forbidden');
        return rejectRequest(res, 417, 'expectation-failed');
      };
      server.on('checkContinue', rejectExpectation);
      server.on('checkExpectation', rejectExpectation);
    }
    await bind(browser, browserPort);
    await bind(report, config.reportPort);
    // Reconciliation can retire devices permanently. Both TLS listeners must bind first.
    const { memberTeams: _memberTeams, ...registryConfig } = config;
    registry = await createRegistry({
      ...registryConfig, syntheticDeviceAudits, serviceReaders, ...(memberTeams === undefined ? {} : { memberTeams }),
    }, registryDependencies);
    if (organizationRecovery !== null) {
      const recovery = await createOrganizationRecovery({ config, registry, ...organizationRecovery });
      auth = recovery.auth;
      handleRecovery = recovery.handleRecovery;
    }
    if (typeof auth?.bindConsoleAuthority === 'function' &&
        typeof registry?.consoleAuthority === 'function') {
      auth.bindConsoleAuthority(member => registry.consoleAuthority(member));
    }
    consoleGateway = openConsoleGateway({ auth, registry, config });
    if (config.developmentEnrollmentCodes === true) enrollmentLimit = createEnrollmentCodeLimiter(config.db);
    const serviceRoutes = new Map([
      [SERVICE_INVENTORY_PATH, serviceInventoryRoute(registry, serviceReaders)],
      [SERVICE_WATCHES_PATH, serviceWatchesRoute(registry, serviceReaders)],
      [SERVICE_POLICY_PATH, servicePolicyRoute(registry, serviceReaders)],
    ]);
    if (supportSite !== null) {
      ticketStore = openTicketStore({
        filename: `${config.db}.tickets.sqlite`, site: supportSite, members: [...supportMembers],
        isStaffEligible: createSupportStaffCheck({
          registry, site: supportSite, members: config.members, memberIds: supportMembers,
        }),
        requireConsentVersion: true,
        workflowOnly: true,
      });
      let publicPortals = null;
      if (supportPublicDir !== null) publicPortals = await createSupportPortals(supportPublicDir);
      ticketRoutes = createSupportRoutes({
        auth, registry, store: ticketStore, site: supportSite, origin: config.origin,
        memberIds: supportMembers, members: config.members, publicPortals,
      });
    }
    const browserRequest = mountOrganizationRecovery(handleRecovery,
      browserRoutes(auth, registry, ui, config.origin, serviceRoutes, enrollmentLimit, createSoftwareReader(dependencies),
        createPolicyFreshnessDetailRoute(auth, registry, dependencies.policyFreshness), consoleGateway));
    browser.on('request', listener(browserHost, ticketRoutes === null ? browserRequest
      : async (req, res, address) => {
          if (await ticketRoutes(req, res, address)) return;
          return browserRequest(req, res, address);
        }));
    report.on('request', listener(reportHost, reportRoutes(registry, syntheticDeviceAudits, consoleGateway, config)));
    if (webhookDeliveryRequired(config)) {
      webhookDelivery = startWebhookDelivery({
        gateway: { runTransaction: consoleGateway.runWebhookTransaction },
        config,
        onError: reportWebhookDeliveryError,
      });
    }
    ready = true;
  } catch (error) {
    await close();
    throw error;
  }
  let closing;
  return { browser, report, close: () => closing ??= close() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) {
    console.error('Usage: node server.mjs CONFIG');
    process.exitCode = 1;
  } else {
    try {
      const server = await startServer(await readConfig(process.argv[2]));
      const shutdown = () => server.close().catch(() => {
        console.error('Management server shutdown failed');
        process.exitCode = 1;
      });
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    } catch {
      console.error('Management server startup failed');
      process.exitCode = 1;
    }
  }
}
