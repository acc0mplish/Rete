// Route console actions to their domain module by the leading prefix.

import { RequestError } from '../server/http.mjs';
import { shell } from './shell.mjs';
import { telemetry } from './telemetry.mjs';
import { jobs } from './jobs.mjs';
import { directory } from './directory.mjs';
import { modules } from './modules.mjs';
import { connections } from './connections.mjs';
import { policy } from './policy.mjs';
import { approval } from './approval.mjs';
import { insights } from './insights.mjs';
import { webhooks } from './webhooks.mjs';

function access(ctx, action, payload) {
  if (action !== 'access.self') {
    if (typeof ctx.requireAdmin !== 'function') throw new RequestError(503, 'unavailable');
    ctx.requireAdmin();
  }
  if (!ctx.registry || typeof ctx.registry.consoleAccess !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  const result = ctx.registry.consoleAccess(ctx.member, action, payload, ctx.now);
  if (action === 'access.set' && ctx.accessAuditProjection !== true &&
      typeof ctx.audit === 'function') {
    ctx.audit('access.set', 'console-access', 'access updated');
  }
  return result;
}

function employee(ctx, action, payload) {
  if (action !== 'employee.list') throw new RequestError(404, 'not-found');
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length !== 0) {
    throw new RequestError(400, 'invalid-request');
  }
  if (!ctx.registry || typeof ctx.registry.employeeDevices !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  return ctx.registry.employeeDevices(ctx.member);
}

const EMPLOYEE_ACTIONS = new Set([
  'shell.read', 'shell.save', 'shell.reset', 'shell.ack', 'access.self', 'employee.list',
]);

function consoleRole(ctx) {
  const role = ctx?.session?.duty?.role;
  if (typeof role === 'string') return role;
  return typeof ctx?.role === 'string' ? ctx.role : null;
}

function reportsGranted(ctx) {
  const grants = ctx?.session?.duty?.grants;
  return Array.isArray(grants) && grants.includes('reports');
}

function roleAllows(ctx, action) {
  if (action.startsWith('policy.')) return ctx?.admin === true;
  const role = consoleRole(ctx);
  if (role !== 'employee' && role !== 'delegate') return true;
  if (ctx.admin === true) return true;
  if (EMPLOYEE_ACTIONS.has(action)) return true;
  if (role !== 'delegate') return false;
  if (action === 'directory.list' || action === 'directory.select') return true;
  return action === 'telemetry.read' && reportsGranted(ctx);
}

const DOMAINS = new Map([
  ['shell', shell],
  ['telemetry', telemetry],
  ['jobs', jobs],
  ['directory', directory],
  ['modules', modules],
  ['access', access],
  ['connection', connections],
  ['employee', employee],
  ['policy', policy],
  ['approval', approval],
  ['webhook', webhooks],
  ['audit', insights],
  ['analytics', insights],
]);

function requireWebhookAdmin(ctx) {
  if (ctx === null || typeof ctx !== 'object') {
    throw new RequestError(503, 'unavailable');
  }
  if (typeof ctx.requireAdmin !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  ctx.requireAdmin();
  if (ctx.admin !== true) throw new RequestError(403, 'forbidden');
}

export function dispatch(ctx, action, payload) {
  if (typeof action !== 'string') throw new RequestError(404, 'not-found');
  const separator = action.indexOf('.');
  if (separator <= 0 || separator === action.length - 1) {
    throw new RequestError(404, 'not-found');
  }
  const handler = DOMAINS.get(action.slice(0, separator));
  if (!handler) throw new RequestError(404, 'not-found');
  if (action.startsWith('webhook.')) requireWebhookAdmin(ctx);
  if (!roleAllows(ctx, action)) throw new RequestError(403, 'forbidden');
  return handler(ctx, action, payload);
}
