import { isDeviceId } from '../registry/validation.mjs';
import { serveRecoveryOperator } from './recovery-page.mjs';

const RECOVERY_FIELDS = ['directory', 'inventory', 'recoveryAudit', 'accessToken'];
const RECOVERY_PATH = '/organization/recovery';
const RECOVERY_PREFIX = `${RECOVERY_PATH}/`;
const RECOVERY_STATUS = `${RECOVERY_PREFIX}status`;

function invalid(code = 'invalid-organization-recovery') {
  return Object.assign(new Error(code), { status: 400, code });
}

function plainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validAccessToken(value) {
  return typeof value === 'function';
}

export function parseOrganizationRecovery(config, dependencies) {
  if (!Object.hasOwn(dependencies, 'organizationRecovery') ||
      dependencies.organizationRecovery === undefined) return null;
  if (dependencies.createAuth !== undefined) throw invalid();
  if (!isDeviceId(config?.organization?.id)) throw invalid('invalid-organization');
  if (!Object.hasOwn(config?.oidc ?? {}, 'requireAdminMfa') ||
      config.oidc.requireAdminMfa !== true) throw invalid('organization-admin-mfa-required');
  if (typeof config?.oidc?.issuer !== 'string' || config.oidc.issuer.trim() === '') {
    throw invalid('invalid-organization-recovery');
  }
  const options = dependencies.organizationRecovery;
  if (!plainRecord(options) || Reflect.ownKeys(options).length !== RECOVERY_FIELDS.length ||
      !RECOVERY_FIELDS.every(field => Object.hasOwn(options, field))) throw invalid();
  const { directory, inventory, recoveryAudit, accessToken } = options;
  if (directory === null || typeof directory !== 'object' || Array.isArray(directory) ||
      typeof directory.resolve !== 'function' || typeof directory.list !== 'function') throw invalid();
  if (typeof inventory !== 'function' || typeof recoveryAudit !== 'function' ||
      !validAccessToken(accessToken)) throw invalid();
  return Object.freeze({ directory, inventory, recoveryAudit, accessToken });
}

export async function createOrganizationRecovery({
  config, registry, directory, inventory, recoveryAudit, accessToken,
}) {
  if (registry === null || typeof registry !== 'object') throw invalid();
  const [consoleModule, idpModule] = await Promise.all([
    import('../organization/oidc-console.mjs'),
    import('../organization/recovery-session/idp.mjs'),
  ]);
  const createConsole = consoleModule?.createAuthenticatedOrganizationConsole;
  const createProvider = idpModule?.createKeycloakRecovery;
  if (typeof createConsole !== 'function' || typeof createProvider !== 'function') throw invalid();
  const recoveryProvider = createProvider({ issuer: config.oidc.issuer, accessToken });
  let auth;
  const integration = await createConsole({
    config, registry, directory, inventory, clock: Date.now, recoveryAudit, recoveryProvider,
    onAuthReady: value => { auth = value; },
  });
  if (!auth || typeof auth.handle !== 'function' || typeof auth.member !== 'function') throw invalid();
  if (typeof integration?.handleRecovery !== 'function') throw invalid();
  return Object.freeze({
    auth,
    handleRecovery: (req, res) => integration.handleRecovery(req, res),
  });
}

function requestedPath(req, address) {
  if (address !== undefined) {
    return address !== null && typeof address === 'object' && typeof address.path === 'string' ?
      address.path : null;
  }
  const raw = req?.url;
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('#')) {
    return null;
  }
  const query = raw.indexOf('?');
  return query === -1 ? raw : raw.slice(0, query);
}

export function mountOrganizationRecovery(handleRecovery, route) {
  if (typeof route !== 'function') throw invalid();
  if (handleRecovery === null || handleRecovery === undefined) return route;
  if (typeof handleRecovery !== 'function') throw invalid();
  return async (req, res, address) => {
    const path = requestedPath(req, address);
    if (path === RECOVERY_STATUS) {
      if (await handleRecovery(req, res)) return;
    } else if (path === RECOVERY_PATH || (typeof path === 'string' && path.startsWith(RECOVERY_PREFIX))) {
      if (await serveRecoveryOperator(req, res, address)) return;
      if (await handleRecovery(req, res)) return;
    }
    return route(req, res, address);
  };
}
