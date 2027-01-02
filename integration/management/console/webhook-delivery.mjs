import { createHmac } from 'node:crypto';
import { parseHttpsUrl } from './webhooks.mjs';

const DEFAULT_INTERVAL_MS = 1000;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_MAX_REQUEST_BYTES = 256 * 1024;
const MAX_INTERVAL_MS = 60_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_SIGNATURE_HEADER = 'x-webhook-signature';
const USER_AGENT = 'Rete-Webhook/1';
const ABORTED = Symbol('webhook-delivery-aborted');
const REASON_TIMEOUT = 'timeout';
const REASON_NETWORK = 'network-error';
const REASON_REDIRECT = 'redirect';
const REASON_RESPONSE_TOO_LARGE = 'response-too-large';
const REASON_INVALID_RESPONSE = 'invalid-response';
const REASON_TRANSPORT = 'transport-error';
const MAX_SETTLE_ATTEMPTS = 3;

function clampInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

function headerName(value) {
  if (typeof value !== 'string') return DEFAULT_SIGNATURE_HEADER;
  const name = value.trim().toLowerCase();
  return /^[a-z0-9-]+$/.test(name) ? name : DEFAULT_SIGNATURE_HEADER;
}

function readSettings(config) {
  const root = config && typeof config === 'object' ? config : {};
  const sources = [root.webhookDelivery, root.webhooks, root.webhook, root].filter(
    (source) => source && typeof source === 'object',
  );
  const pick = (...keys) => {
    for (const key of keys) {
      for (const source of sources) {
        if (source[key] !== undefined) return source[key];
      }
    }
    return undefined;
  };

  return {
    timeoutMs: clampInt(pick('timeoutMs', 'webhookTimeoutMs'), DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS),
    maxResponseBytes: clampInt(
      pick('maxResponseBytes', 'webhookMaxResponseBytes'),
      DEFAULT_MAX_RESPONSE_BYTES,
      0,
      MAX_RESPONSE_BYTES,
    ),
    maxRequestBytes: clampInt(
      pick('maxRequestBytes', 'webhookMaxRequestBytes', 'maxPayloadBytes'),
      DEFAULT_MAX_REQUEST_BYTES,
      0,
      MAX_REQUEST_BYTES,
    ),
    signatureHeader: headerName(pick('signatureHeader', 'webhookSignatureHeader')),
  };
}

function validateWebhookUrl(value) {
  // Webhook destinations are HTTPS-only; unsafe options never relax this.
  return parseHttpsUrl(value) === null ? REASON_TRANSPORT : null;
}

function buildHeaders(claim, settings) {
  const headers = {
    'content-type': 'application/json',
    'user-agent': USER_AGENT,
  };
  if (claim.secret) {
    const digest = createHmac('sha256', claim.secret).update(claim.body, 'utf8').digest('hex');
    headers[settings.signatureHeader] = `sha256=${digest}`;
  }
  return headers;
}

function awaitWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(ABORTED);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(ABORTED);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function getHeader(response, name) {
  const headers = response && typeof response === 'object' ? response.headers : null;
  if (!headers || typeof headers !== 'object') return null;
  try {
    if (typeof headers.get === 'function') return headers.get(name);
  } catch {
    return null;
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) return headers[key];
  }
  return null;
}

function byteLength(value) {
  if (typeof value === 'string') return Buffer.byteLength(value);
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  return null;
}

function cancelBody(response) {
  const body = response?.body;
  if (!body) return;
  try {
    if (typeof body.cancel === 'function') {
      const result = body.cancel();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } else if (typeof body.destroy === 'function') {
      body.destroy();
    }
  } catch {
    // Response cleanup is best-effort only.
  }
}

function cancelReader(reader) {
  try {
    const result = reader.cancel();
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch {
    // Response cleanup is best-effort only.
  }
}

async function consumeBounded(response, signal, maxBytes) {
  if (signal.aborted) throw ABORTED;

  const declared = getHeader(response, 'content-length');
  if (declared !== null && declared !== undefined && /^\s*\d+\s*$/.test(String(declared))) {
    const length = Number(declared);
    if (Number.isSafeInteger(length) && length > maxBytes) {
      cancelBody(response);
      return { tooLarge: true };
    }
  }

  const body = response?.body;
  if (body === null || body === undefined) return { tooLarge: false };

  const directLength = byteLength(body);
  if (directLength !== null) return { tooLarge: directLength > maxBytes };

  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    let total = 0;
    try {
      for (;;) {
        const step = await awaitWithAbort(reader.read(), signal);
        if (step.done) return { tooLarge: false };
        total += byteLength(step.value) ?? 0;
        if (total > maxBytes) {
          cancelReader(reader);
          return { tooLarge: true };
        }
      }
    } catch (error) {
      cancelReader(reader);
      throw error;
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // The stream may already be closed or cancelled.
      }
    }
  }

  if (typeof body[Symbol.asyncIterator] === 'function') {
    const iterator = body[Symbol.asyncIterator]();
    let total = 0;
    try {
      for (;;) {
        const step = await awaitWithAbort(iterator.next(), signal);
        if (step.done) return { tooLarge: false };
        total += byteLength(step.value) ?? 0;
        if (total > maxBytes) return { tooLarge: true };
      }
    } finally {
      if (typeof iterator.return === 'function') {
        try {
          const result = iterator.return();
          if (result && typeof result.catch === 'function') result.catch(() => {});
        } catch {
          // Response cleanup is best-effort only.
        }
      }
    }
  }

  return { tooLarge: false };
}

async function mapResponse(response, signal, maxResponseBytes, abortReason) {
  if (!response || typeof response !== 'object') return { code: null, reason: REASON_INVALID_RESPONSE };
  const status = response.status;
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    return { code: null, reason: REASON_INVALID_RESPONSE };
  }
  if (status >= 300 && status < 400) {
    cancelBody(response);
    return { code: status, reason: REASON_REDIRECT };
  }
  if (status < 200 || status >= 300) {
    cancelBody(response);
    return { code: status, reason: REASON_TRANSPORT };
  }
  if (response.redirected === true) {
    cancelBody(response);
    // A followed redirect is a transport failure even on a 2xx status.
    return { code: null, reason: REASON_REDIRECT };
  }

  try {
    const { tooLarge } = await consumeBounded(response, signal, maxResponseBytes);
    if (signal.aborted) throw ABORTED;
    if (tooLarge) return { code: null, reason: REASON_RESPONSE_TOO_LARGE };
    return { code: status, reason: null };
  } catch (error) {
    if (error === ABORTED || signal.aborted) return { code: null, reason: abortReason() };
    // A 2xx status with a body transport error is failed, not sent.
    return { code: null, reason: REASON_TRANSPORT };
  }
}

async function deliverClaim(claim, settings, transport, shutdownSignal) {
  if (!claim || typeof claim !== 'object') return { code: null, reason: REASON_TRANSPORT };

  const urlProblem = validateWebhookUrl(claim.url);
  if (urlProblem) return { code: null, reason: urlProblem };
  if (typeof claim.body !== 'string') return { code: null, reason: REASON_TRANSPORT };
  if (Buffer.byteLength(claim.body, 'utf8') > settings.maxRequestBytes) {
    return { code: null, reason: REASON_TRANSPORT };
  }
  if (!transport) return { code: null, reason: REASON_TRANSPORT };

  let headers;
  try {
    headers = buildHeaders(claim, settings);
  } catch {
    return { code: null, reason: REASON_TRANSPORT };
  }

  const controller = new AbortController();
  const onShutdown = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  if (shutdownSignal.aborted) controller.abort();
  else shutdownSignal.addEventListener('abort', onShutdown, { once: true });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (!controller.signal.aborted) controller.abort();
  }, settings.timeoutMs);
  timer.unref?.();

  const abortReason = () => {
    if (timedOut) return REASON_TIMEOUT;
    return REASON_TRANSPORT;
  };

  try {
    let response;
    try {
      const request = Promise.resolve().then(() =>
        transport(claim.url, {
          method: 'POST',
          headers,
          body: claim.body,
          signal: controller.signal,
          redirect: 'manual',
        }),
      );
      response = await awaitWithAbort(request, controller.signal);
    } catch (error) {
      if (error === ABORTED || controller.signal.aborted) {
        return { code: null, reason: abortReason() };
      }
      return { code: null, reason: REASON_NETWORK };
    }
    if (controller.signal.aborted) return { code: null, reason: abortReason() };
    return await mapResponse(response, controller.signal, settings.maxResponseBytes, abortReason);
  } finally {
    clearTimeout(timer);
    shutdownSignal.removeEventListener('abort', onShutdown);
  }
}

export function startWebhookDelivery(options = {}) {
  const {
    gateway,
    config,
    post,
    intervalMs,
    claim: injectedClaim,
    claimWebhook: injectedClaimWebhook,
    settle: injectedSettle,
    settleWebhook: injectedSettleWebhook,
    audit: auditOption,
    onError,
  } = options ?? {};

  if (!gateway || typeof gateway.runTransaction !== 'function') {
    throw new TypeError('gateway.runTransaction is required');
  }
  if (post !== undefined && typeof post !== 'function') {
    throw new TypeError('post must be a function');
  }

  const claimHandler = injectedClaim ?? injectedClaimWebhook;
  const settleHandler = injectedSettle ?? injectedSettleWebhook;
  if (claimHandler !== undefined && typeof claimHandler !== 'function') {
    throw new TypeError('claim must be a function');
  }
  if (settleHandler !== undefined && typeof settleHandler !== 'function') {
    throw new TypeError('settle must be a function');
  }

  const serverConfig = config ?? {};
  const settings = readSettings(serverConfig);
  const interval = clampInt(intervalMs, DEFAULT_INTERVAL_MS, 1, MAX_INTERVAL_MS);
  const transport =
    post ??
    (typeof globalThis.fetch === 'function'
      ? (url, init) => globalThis.fetch(url, init)
      : null);

  const report = (code) => {
    if (typeof onError !== 'function') return;
    try {
      onError(code);
    } catch {
      // Error reporting must not break delivery.
    }
  };

  let handlersPromise = null;
  const loadHandlers = () => {
    if (handlersPromise) return handlersPromise;
    if (claimHandler && settleHandler) {
      handlersPromise = Promise.resolve({
        claim: claimHandler, settle: settleHandler, claimReal: false, settleReal: false,
      });
      return handlersPromise;
    }
    handlersPromise = import('./webhooks.mjs').then((module) => {
      const claim = claimHandler ?? module.claimWebhook;
      const settle = settleHandler ?? module.settleWebhook;
      if (typeof claim !== 'function' || typeof settle !== 'function') {
        throw new TypeError('webhooks module handlers are unavailable');
      }
      return {
        claim,
        settle,
        claimReal: claimHandler === undefined,
        settleReal: settleHandler === undefined,
      };
    });
    return handlersPromise;
  };

  const resolveAudit = (context, real) => {
    const audit = context?.audit;
    if (typeof audit === 'function') return audit;
    if (real) throw new TypeError('transaction audit callback is required');
    // Preserve explicit audit values for test-injected handlers only.
    return auditOption;
  };

  const shutdown = new AbortController();
  let closing = false;
  let timer = null;
  let inFlight = null;
  let closePromise = null;

  const settleClaim = async (handlers, claim, outcome) => {
    if (!claim || typeof claim !== 'object' || claim.id === undefined || claim.id === null) return;
    const receipt = { id: claim.id, code: outcome.code, reason: outcome.reason };
    for (let attempt = 0; attempt < MAX_SETTLE_ATTEMPTS; attempt += 1) {
      try {
        await gateway.runTransaction((supplied) => {
          const context = supplied && typeof supplied === 'object' ? supplied : {};
          const { db, now } = context;
          const audit = resolveAudit(context, handlers.settleReal);
          return handlers.settle(
            { db, config: serverConfig, now, audit },
            { id: receipt.id, code: receipt.code, reason: receipt.reason },
          );
        });
        return;
      } catch {
        // Durable settlement is retried on a fresh transaction; the HTTP
        // request and claim are never repeated.
      }
    }
    report('settle_failed');
  };

  const runOnce = async () => {
    if (closing) return;

    let handlers;
    try {
      handlers = await loadHandlers();
    } catch {
      report('handlers_unavailable');
      return;
    }
    if (closing) return;

    let claimed;
    try {
      claimed = await gateway.runTransaction((supplied) => {
        const context = supplied && typeof supplied === 'object' ? supplied : {};
        const { db, now } = context;
        const audit = resolveAudit(context, handlers.claimReal);
        return handlers.claim({ db, config: serverConfig, now, audit });
      });
    } catch {
      report('claim_failed');
      return;
    }
    if (claimed === null || claimed === undefined) return;

    if (closing || shutdown.signal.aborted) {
      await settleClaim(handlers, claimed, { code: null, reason: REASON_TRANSPORT });
      return;
    }

    let outcome;
    try {
      outcome = await deliverClaim(claimed, settings, transport, shutdown.signal);
    } catch {
      outcome = { code: null, reason: REASON_TRANSPORT };
    }
    await settleClaim(handlers, claimed, outcome);
  };

  const schedule = () => {
    if (closing || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      launch();
    }, interval);
    timer.unref?.();
  };

  const launch = () => {
    if (closing) return;
    const run = runOnce().catch(() => {
      report('loop_error');
    });
    inFlight = run;
    const done = () => {
      if (inFlight === run) inFlight = null;
      if (!closing) schedule();
    };
    run.then(done, done);
  };

  const close = () => {
    if (closePromise) return closePromise;
    closing = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!shutdown.signal.aborted) shutdown.abort();
    const current = inFlight;
    closePromise = (async () => {
      if (current) {
        try {
          await current;
        } catch {
          // The loop reports its own failures.
        }
      }
    })();
    return closePromise;
  };

  launch();

  return { close };
}
