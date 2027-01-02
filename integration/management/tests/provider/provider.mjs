import { createHash, generateKeyPairSync, randomBytes, sign, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { basename } from 'node:path';
import { adminMfaClaims } from './amr.mjs';

const standardIssuer = 'https://localhost:9445';
const consoleIssuer = 'https://localhost:30449';
const consoleRedirectUri = 'https://console.localhost:30443/auth/callback';
const discoveryPath = '/.well-known/openid-configuration';
const standardSubjects = ['u1', 'u2', 'outsider'];
const consoleSubjects = ['u1', 'u2', 'u3', 'outsider'];
const consoleMfaSubjects = new Set(['u1', 'u3']);
const scaleSubjects = Array.from({ length: 20 }, (_, index) =>
  `scale-operator-${String(index + 1).padStart(2, '0')}`);
const flowLifetime = 5 * 60_000;
const codeLifetime = 60_000;

const randomId = () => randomBytes(32).toString('base64url');
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const digest = value => createHash('sha256').update(value).digest();
const matches = (left, right) => timingSafeEqual(digest(left), digest(right));

function reply(response, status, body, type = 'application/json', headers = {}) {
  response.writeHead(status, { 'content-type': type, ...headers });
  response.end(type === 'application/json' ? JSON.stringify(body) : body);
}

function error(response, status, code, headers) {
  reply(response, status, { error: code }, 'application/json', headers);
}

function remember(entries, value, lifetime) {
  const now = Date.now();
  for (const [id, entry] of entries) {
    if (entry.expires <= now) entries.delete(id);
  }
  if (entries.size >= 256) return null;
  const id = randomId();
  entries.set(id, { ...value, expires: now + lifetime });
  return id;
}

function take(entries, id) {
  const entry = entries.get(id);
  entries.delete(id);
  return entry?.expires > Date.now() ? entry : null;
}

function unique(parameters) {
  return new Set(parameters.keys()).size === parameters.size;
}

async function readForm(request) {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/x-www-form-urlencoded') {
    return null;
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 8192) {
      request.resume();
      return null;
    }
    chunks.push(chunk);
  }
  const parameters = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  return unique(parameters) ? parameters : null;
}

function authenticate(header, config) {
  const basic = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(header ?? '');
  if (!basic) return false;
  const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  if (separator < 0) return false;
  const decode = value => decodeURIComponent(value.replaceAll('+', ' '));
  try {
    const id = decode(decoded.slice(0, separator));
    const secret = decode(decoded.slice(separator + 1));
    return id === config.clientId && matches(secret, config.clientSecret);
  } catch {
    return false;
  }
}

function loginForm(flowId, subjects) {
  const buttons = subjects.map(subject =>
    `<button type="submit" name="subject" value="${subject}" data-subject="${subject}">${subject}</button>`,
  ).join('\n');
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Test account sign-in</title>
<h1>Select a test account</h1>
<form method="post" action="/authorize">
<input type="hidden" name="flow" value="${flowId}">
${buttons}
</form></html>`;
}

function createProvider(config, tls) {
  const fixture = config.testConsoleFixture === true;
  const providerIssuer = fixture ? consoleIssuer : standardIssuer;
  const providerHost = fixture ? 'localhost:30449' : 'localhost:9445';
  const subjects = fixture ? consoleSubjects
    : config.enableScaleSubjects === true ? scaleSubjects : standardSubjects;
  const consoleOrigin = new URL(config.redirectUri).origin;
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = randomId();
  const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }] };
  const flows = new Map();
  const codes = new Map();
  const discovery = {
    issuer: providerIssuer,
    authorization_endpoint: providerIssuer + '/authorize',
    token_endpoint: providerIssuer + '/token',
    jwks_uri: providerIssuer + '/jwks',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    token_endpoint_auth_methods_supported: ['client_secret_basic'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['openid'],
  };

  function authorize(parameters, response) {
    const state = parameters.get('state');
    const nonce = parameters.get('nonce');
    const challenge = parameters.get('code_challenge');
    if (!unique(parameters) || parameters.get('client_id') !== config.clientId ||
        parameters.get('redirect_uri') !== config.redirectUri || parameters.get('response_type') !== 'code' ||
        parameters.get('scope') !== 'openid' || !state || !nonce ||
        parameters.get('code_challenge_method') !== 'S256' || !/^[\w-]{43}$/.test(challenge ?? '') ||
        (parameters.has('response_mode') && parameters.get('response_mode') !== 'query')) {
      return error(response, 400, 'invalid_request');
    }
    const flowId = remember(flows, { state, nonce, challenge }, flowLifetime);
    if (!flowId) return error(response, 503, 'temporarily_unavailable');
    response.setHeader('referrer-policy', 'strict-origin');
    reply(response, 200, loginForm(flowId, subjects), 'text/html; charset=utf-8');
  }

  async function selectAccount(request, response) {
    if (request.headers.origin !== providerIssuer) return error(response, 400, 'invalid_request');
    const form = await readForm(request);
    const subject = form?.get('subject');
    if (!subjects.includes(subject)) return error(response, 400, 'invalid_request');
    const flow = take(flows, form.get('flow'));
    if (!flow) return error(response, 400, 'invalid_request');
    const authTime = Math.floor(Date.now() / 1000);
    const code = remember(codes, {
      nonce: flow.nonce, challenge: flow.challenge, subject, authTime,
    }, codeLifetime);
    if (!code) return error(response, 503, 'temporarily_unavailable');
    const callback = new URL(config.redirectUri);
    callback.searchParams.set('code', code);
    callback.searchParams.set('state', flow.state);
    response.writeHead(303, { location: callback.href }).end();
  }

  async function exchange(request, response) {
    if (!authenticate(request.headers.authorization, config)) {
      return error(response, 401, 'invalid_client', { 'www-authenticate': 'Basic realm="test-provider"' });
    }
    const form = await readForm(request);
    if (!form || form.has('client_secret') ||
        (form.has('client_id') && form.get('client_id') !== config.clientId)) {
      return error(response, 400, 'invalid_request');
    }
    if (form.get('grant_type') !== 'authorization_code') {
      return error(response, 400, 'unsupported_grant_type');
    }
    const grant = take(codes, form.get('code'));
    const verifier = form.get('code_verifier') ?? '';
    if (!grant || form.get('redirect_uri') !== config.redirectUri ||
        !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
        !matches(digest(verifier).toString('base64url'), grant.challenge)) {
      return error(response, 400, 'invalid_grant');
    }

    const now = Math.floor(Date.now() / 1000);
    const fixtureClaims = fixture && consoleMfaSubjects.has(grant.subject) &&
      Number.isSafeInteger(grant.authTime)
      ? { amr: ['pwd', 'mfa'], auth_time: grant.authTime }
      : {};
    const claims = {
      iss: providerIssuer, sub: grant.subject, aud: config.clientId,
      iat: now, exp: now + 300, nonce: grant.nonce,
      ...adminMfaClaims(config.testAdminMfa, grant.subject),
      ...fixtureClaims,
    };
    const payload = `${encode({ alg: 'RS256', kid, typ: 'JWT' })}.${encode(claims)}`;
    const signature = sign('RSA-SHA256', Buffer.from(payload), privateKey).toString('base64url');
    reply(response, 200, {
      access_token: randomId(), token_type: 'Bearer', expires_in: 300,
      id_token: `${payload}.${signature}`,
    });
  }

  async function handle(request, response) {
    response.setHeader('cache-control', 'no-store');
    response.setHeader('referrer-policy', 'no-referrer');
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('content-security-policy',
      `default-src 'none'; form-action 'self' ${consoleOrigin}; frame-ancestors 'none'; base-uri 'none'`);
    if (request.headers.host !== providerHost || !request.url?.startsWith('/') ||
        request.url.startsWith('//')) {
      return error(response, 400, 'invalid_request');
    }
    const url = new URL(request.url, providerIssuer);
    if (url.origin !== providerIssuer) return error(response, 400, 'invalid_request');
    switch (`${request.method} ${url.pathname}`) {
      case `GET ${discoveryPath}`: return reply(response, 200, discovery);
      case 'GET /jwks': return reply(response, 200, jwks);
      case 'GET /authorize': return authorize(url.searchParams, response);
      case 'POST /authorize': return selectAccount(request, response);
      case 'POST /token': return exchange(request, response);
      default: return error(response, 404, 'not_found');
    }
  }

  return createServer({ ...tls, requestTimeout: 10_000, headersTimeout: 10_000 }, (request, response) => {
    handle(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else error(response, 500, 'server_error');
    });
  });
}

async function main() {
  if (process.argv.length !== 3) {
    console.error('Usage: node provider.mjs CONFIG');
    process.exitCode = 1;
    return;
  }

  const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
  const fields = ['issuer', 'cert', 'key', 'clientId', 'clientSecret', 'redirectUri'];
  const fixture = config?.testConsoleFixture === true;
  const modeValid = fixture
    ? config.issuer === consoleIssuer &&
      config.redirectUri === consoleRedirectUri &&
      (config.enableScaleSubjects === undefined || config.enableScaleSubjects === false) &&
      (config.testAdminMfa === undefined || config.testAdminMfa === false)
    : config?.issuer === standardIssuer &&
      !(config.enableScaleSubjects === true && basename(process.argv[2]) !== 'provider-scale.json');
  if (!config || fields.some(field => typeof config[field] !== 'string' || !config[field].trim()) ||
      (config.testConsoleFixture !== undefined && typeof config.testConsoleFixture !== 'boolean') ||
      !modeValid || !config.cert.startsWith('/') || !config.key.startsWith('/') ||
      !/^https:\/\/console\.localhost(?::[0-9]+)?\/auth\/callback$/.test(config.redirectUri) ||
      new URL(config.redirectUri).hostname !== 'console.localhost') {
    throw new Error('Invalid configuration');
  }

  const [cert, key] = await Promise.all([readFile(config.cert), readFile(config.key)]);
  const server = createProvider(config, { cert, key });
  server.on('error', () => {
    console.error('Test OIDC provider listener failed.');
    process.exitCode = 1;
  });
  server.listen(fixture ? 30449 : 9445, '127.0.0.1');
}

main().catch(() => {
  console.error('Test OIDC provider could not start. Check configuration and TLS files.');
  process.exitCode = 1;
});
