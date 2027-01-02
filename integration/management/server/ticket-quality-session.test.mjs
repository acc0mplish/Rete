import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openTicketStore } from './ticket-store.mjs';
import { readTicketQuality } from './ticket-quality.mjs';
import { createTicketQualitySession } from './ticket-quality-session.mjs';

const WAIT_MS = 8000;
const POLL_MS = 20;
const RUN_POLL_MS = 20;
const VIEW_ONLY = Object.freeze({
  allowViewScreen: true,
  allowMouseKeyboard: false,
  allowFileClipboard: false,
  enablePrivacyScreen: false,
});
const NO_VIEW = Object.freeze({
  allowViewScreen: false,
  allowMouseKeyboard: false,
  allowFileClipboard: false,
  enablePrivacyScreen: false,
});

async function waitFor(read, accept, label, timeout = WAIT_MS) {
  const deadline = Date.now() + timeout;
  for (;;) {
    let last;
    try {
      last = read();
    } catch {
      last = undefined;
    }
    if (accept(last)) return last;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

function within(promise, label, timeout = WAIT_MS) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeout);
  });
  return Promise.race([Promise.resolve(promise), limit]).finally(() => clearTimeout(timer));
}

function readSnapshot(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readTicketEntry(file, ticketId) {
  const snapshot = readSnapshot(file);
  if (snapshot === null) return null;
  const matches = snapshot.filter((entry) => entry && entry.ticketId === ticketId);
  return matches.length === 1 ? matches[0] : null;
}

function snapshotCleared(file) {
  const snapshot = readSnapshot(file);
  if (snapshot === null) return !fs.existsSync(file);
  return snapshot.length === 0;
}

function readSample(store, actor, ticketId, version) {
  try {
    return readTicketQuality(store, actor, { action: 'quality', id: ticketId, version }).sample;
  } catch {
    return null;
  }
}

function createWaiting(store, key) {
  return store.customer({
    action: 'create',
    key,
    topic: 'apple',
    name: 'Customer',
    note: 'Needs help',
  }).ticket;
}

function claim(store, actor, ticket) {
  return store.advisor(actor, { action: 'claim', id: ticket.id, version: ticket.version }).ticket;
}

function issue(store, key, permissions) {
  return store.customer({ action: 'issue', key, permissions }).ticket;
}

function start(store, actor, ticket) {
  return store.advisor(actor, { action: 'start', id: ticket.id, version: ticket.version }).ticket;
}

function publicSessionId(site, ownerId, ticketId, version, sessionId) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'ticket-quality-v1',
        site,
        ownerId,
        ticketId,
        version,
        sessionId,
      ])
    )
    .digest('hex');
}

function confirmPayload(intent, outcome) {
  return {
    id: intent.id,
    version: intent.version,
    ownerId: intent.ownerId,
    sessionId: intent.sessionId,
    permissions: intent.permissions,
    outcome,
  };
}

function confirmConnected(store, ticket) {
  const intent = store.hostIntent(ticket.id);
  assert.ok(intent, 'trusted host intent exists after start');
  assert.equal(intent.action, 'start');
  const confirmed = store.confirmHost(confirmPayload(intent, 'connected'));
  assert.equal(confirmed.hostState, 'connected');
  return intent;
}

function activate(store, actor, key) {
  const created = createWaiting(store, key);
  const claimed = claim(store, actor, created);
  const issued = issue(store, key, VIEW_ONLY);
  const started = start(store, actor, issued);
  assert.equal(started.state, 'active');
  assert.ok(started.version > claimed.version);
  const intent = confirmConnected(store, started);
  return { ticket: started, intent };
}

// RemoteSession-shaped mock: only the subscription surface and the flat
// telemetry fields read by the trusted monitor are modeled.
function makeSession(overrides = {}) {
  const listeners = new Set();
  const presentations = new Set();
  let subscribeCalls = 0;
  return {
    id: 'session-1',
    state: 'live',
    mode: 'desktop',
    kind: 'desktop',
    qualityConnection: 1,
    transportEpoch: 1,
    sid: 1,
    stats: { rttMs: 10, width: 1920, height: 1080 },
    qualityEvidence: {
      presentedFps: 29,
      encoderCodec: 'av1',
      requestedFps: 60,
      requestedCodec: 'h264',
      videoMode: 'active',
    },
    ...overrides,
    subscribe(listener) {
      subscribeCalls += 1;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribePresentation(listener) {
      presentations.add(listener);
      return () => presentations.delete(listener);
    },
    emit() {
      for (const listener of Array.from(listeners)) listener();
      for (const listener of Array.from(presentations)) listener();
    },
    listenerCount() {
      return listeners.size + presentations.size;
    },
    subscribeCalls() {
      return subscribeCalls;
    },
  };
}

function makeControlledStore(base) {
  let fail = false;
  let transform = null;
  let confirm = null;
  let missingConfirm = false;
  let calls = 0;
  return {
    advisor(actor, query) {
      calls += 1;
      if (fail) throw new Error('store unavailable');
      const result = base.advisor(actor, query);
      if (transform === null) return result;
      return { ...result, items: transform(result.items) };
    },
    get confirmedSession() {
      if (missingConfirm) return undefined;
      return (actor, ticketId, version) => {
        if (confirm !== null) return confirm(actor, ticketId, version);
        return base.confirmedSession(actor, ticketId, version);
      };
    },
    get calls() {
      return calls;
    },
    setFail(next) {
      fail = next;
    },
    setTransform(next) {
      transform = next;
    },
    setConfirm(next) {
      confirm = next;
    },
    setMissingConfirm(next) {
      missingConfirm = next;
    },
  };
}

function setup(t, { members } = {}) {
  // The child validates canonical, private paths, so use the real temp path.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rete-quality-session-')));
  const dbPath = path.join(root, 'tickets.sqlite');
  const file = path.join(root, 'quality.json');
  const site = 'site-1';
  const actor = { id: 'actor-1', site };
  const other = { id: 'actor-2', site };
  const store = openTicketStore({
    filename: dbPath,
    site,
    ...(members === undefined ? {} : { members }),
  });
  for (const name of fs.readdirSync(root)) {
    if (name.startsWith('tickets.sqlite')) fs.chmodSync(path.join(root, name), 0o600);
  }

  const previousFile = process.env.RETE_SUPPORT_QUALITY_FILE;
  process.env.RETE_SUPPORT_QUALITY_FILE = file;
  let session = makeSession();
  const intents = new Map();
  const stops = [];

  let closed = false;
  const c = {
    root,
    dbPath,
    file,
    site,
    actor,
    other,
    store,
    session,
    readSample(ticket, version = ticket.version) {
      return readSample(store, actor, ticket.id, version);
    },
    entry(ticketId) {
      return readTicketEntry(file, ticketId);
    },
    snapshot() {
      return readSnapshot(file);
    },
    cleared() {
      return snapshotCleared(file);
    },
    activate(key = 'customer-key-1', who = actor) {
      const { ticket, intent } = activate(store, who, key);
      intents.set(ticket.id, intent);
      session.id = intent.sessionId;
      return ticket;
    },
    startIntent(ticketId) {
      return intents.get(ticketId) || null;
    },
    setSession(next) {
      session = next;
      c.session = next;
      return next;
    },
    startHandle({
      store: handleStore = store,
      actor: handleActor = actor,
      session: handleSession = session,
      pollMs = RUN_POLL_MS,
      ...rest
    } = {}) {
      const handle = createTicketQualitySession({
        store: handleStore,
        actor: handleActor,
        session: handleSession,
        dbPath,
        pollMs,
        ...rest,
      });
      let disposed = false;
      const stop = async () => {
        if (disposed) return;
        disposed = true;
        await within(handle.dispose(), 'session handle disposal');
        await within(handle.settled(), 'session handle settled');
      };
      stops.push(() => stop().catch(() => {}));
      return { handle, stop };
    },
  };

  t.after(async () => {
    for (const stop of stops.reverse()) await stop();
    if (previousFile === undefined) delete process.env.RETE_SUPPORT_QUALITY_FILE;
    else process.env.RETE_SUPPORT_QUALITY_FILE = previousFile;
    if (!closed) {
      closed = true;
      try { store.close(); } catch { /* Store teardown is best effort. */ }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return c;
}

async function waitAttached(session, label = 'quality monitor attachment') {
  await waitFor(() => session.listenerCount(), (count) => count >= 3, label);
}

async function waitDetached(session, label = 'quality monitor detachment') {
  await waitFor(() => session.listenerCount(), (count) => count === 1, label);
}

test('publishes real live samples only after assignment, consent and start, then follows target changes', async (t) => {
  const c = setup(t);
  const early = c.startHandle();
  const key = 'customer-key-1';

  // No ticket yet.
  await new Promise((resolve) => setTimeout(resolve, RUN_POLL_MS * 3));
  c.session.emit();
  assert.equal(c.cleared(), true, 'no publication without a ticket');
  assert.equal(fs.existsSync(c.file), false, 'no child starts before authorization');

  // Waiting ticket, then assigned without screen-view consent.
  const created = createWaiting(c.store, key);
  await new Promise((resolve) => setTimeout(resolve, RUN_POLL_MS * 3));
  c.session.emit();
  assert.equal(c.cleared(), true, 'no publication for waiting ticket');

  const claimed = claim(c.store, c.actor, created);
  issue(c.store, key, NO_VIEW);
  await new Promise((resolve) => setTimeout(resolve, RUN_POLL_MS * 3));
  c.session.emit();
  assert.equal(c.cleared(), true, 'no publication for assigned ticket without consent');

  // Fresh consent with screen-view permission, then start.
  const issued = issue(c.store, key, VIEW_ONLY);
  assert.equal(issued.permissions.allowViewScreen, true);
  const active = start(c.store, c.actor, issued);
  assert.equal(active.state, 'active');
  assert.ok(active.version > claimed.version);

  const startIntent = c.store.hostIntent(active.id);
  assert.ok(startIntent, 'trusted host start intent exists after start');
  assert.equal(startIntent.action, 'start');
  assert.equal(c.cleared(), true, 'host start alone does not publish before connection');

  await early.stop();
  c.session.id = startIntent.sessionId;
  c.startHandle();
  await new Promise((resolve) => setTimeout(resolve, RUN_POLL_MS * 3));
  c.session.emit();
  assert.equal(c.cleared(), true, 'no publication before the host confirms the session');
  assert.equal(c.session.listenerCount(), 1, 'no monitor attaches before host confirmation');

  const confirmed = c.store.confirmHost(confirmPayload(startIntent, 'connected'));
  assert.equal(confirmed.hostState, 'connected');
  await waitAttached(c.session, 'monitor attachment after confirmed active consent');
  c.session.emit();

  const expectedId = publicSessionId(
    c.site,
    c.actor.id,
    active.id,
    active.version,
    startIntent.sessionId
  );
  const first = await waitFor(
    () => c.readSample(active),
    (sample) => sample !== null && sample.fps === 29,
    'initial sample readable by readTicketQuality'
  );
  assert.equal(first.sessionId, expectedId);
  assert.notEqual(first.sessionId, startIntent.sessionId, 'raw session id is not exposed publicly');
  assert.equal(first.fps, 29);
  assert.equal(first.codec, 'av1');
  assert.equal(first.rttMs, 10);
  assert.equal(first.width, 1920);
  assert.equal(first.height, 1080);
  assert.deepEqual(first.target, { codec: 'h264', fps: 60 });
  assert.notEqual(first.target.fps, first.fps, 'measured fps stays distinct from target fps');
  assert.notEqual(first.target.codec, first.codec, 'measured codec stays distinct from target codec');
  assert.equal(c.entry(active.id).version, active.version);
  assert.equal(c.entry(active.id).sessionId, startIntent.sessionId, 'private snapshot keeps the raw binding');
  assert.ok(!JSON.stringify(first).includes(startIntent.sessionId), 'raw session id is not exposed');
  assert.ok(!JSON.stringify(first).includes(c.actor.id), 'actor id is not exposed publicly');
  assert.equal(c.snapshot().length, 1);

  c.session.qualityEvidence.presentedFps = 24;
  c.session.qualityEvidence.encoderCodec = 'h264';
  c.session.qualityEvidence.requestedCodec = 'av1';
  c.session.qualityEvidence.requestedFps = 45;
  c.session.stats.rttMs = 33;
  c.session.stats.width = 1280;
  c.session.stats.height = 720;
  c.session.emit();

  const updated = await waitFor(
    () => c.readSample(active),
    (sample) => sample !== null && sample.fps === 24 && sample.target?.fps === 45
      && sample.target?.codec === 'av1',
    'updated sample after target change'
  );
  assert.equal(updated.sessionId, expectedId);
  assert.equal(updated.fps, 24);
  assert.equal(updated.codec, 'h264');
  assert.equal(updated.rttMs, 33);
  assert.equal(updated.width, 1280);
  assert.equal(updated.height, 720);
  assert.deepEqual(updated.target, { codec: 'av1', fps: 45 });
  assert.notEqual(updated.target.fps, updated.fps);
  assert.ok(updated.observedAt >= first.observedAt);
  assert.equal(c.snapshot().length, 1);
});

test('handoff to another owner clears the previous sample and old scope', async (t) => {
  const c = setup(t, { members: ['actor-1', 'actor-2'] });
  const active = c.activate();
  c.startHandle();
  await waitAttached(c.session);
  c.session.emit();

  const first = await waitFor(
    () => c.readSample(active),
    (sample) => sample !== null && sample.fps === 29,
    'initial sample before handoff'
  );
  assert.equal(
    first.sessionId,
    publicSessionId(c.site, c.actor.id, active.id, active.version, c.session.id)
  );

  const handedOff = c.store.advisor(c.actor, {
    action: 'handoff',
    id: active.id,
    version: active.version,
    to: c.other.id,
  }).ticket;
  assert.equal(handedOff.ownerId, c.other.id);

  await waitFor(() => c.cleared(), (ok) => ok === true, 'handoff clears snapshot');
  await waitDetached(c.session, 'monitor detachment after handoff');
  assert.equal(c.entry(active.id), null);
  assert.equal(c.readSample(active, active.version), null, 'old sample is no longer readable');
  assert.throws(
    () => readTicketQuality(c.store, c.actor, { action: 'quality', id: active.id, version: active.version }),
    { status: 404 }
  );

  // No stale value reappears after the former owner's session ticks again.
  c.session.emit();
  await new Promise((resolve) => setTimeout(resolve, RUN_POLL_MS * 3));
  assert.equal(c.cleared(), true);
  assert.equal(c.entry(active.id), null);
});

test('ticket version changes and consent revocation clear stale samples and old scopes', async (t) => {
  const c = setup(t);
  const key = 'customer-key-2';
  const active = c.activate(key);
  const oldStart = c.startIntent(active.id);
  assert.ok(oldStart, 'trusted old start is recorded');
  assert.equal(oldStart.sessionId, c.session.id);
  c.startHandle();
  await waitAttached(c.session);
  c.session.emit();

  const oldExpectedId = publicSessionId(
    c.site,
    c.actor.id,
    active.id,
    active.version,
    oldStart.sessionId
  );
  const initial = await waitFor(
    () => c.readSample(active),
    (sample) => sample !== null && sample.fps === 29,
    'initial sample before version change'
  );
  assert.equal(initial.sessionId, oldExpectedId);

  // Reissuing consent rotates the version and moves the active ticket back to assigned.
  const reissued = issue(c.store, key, VIEW_ONLY);
  assert.ok(reissued.version > active.version);
  await waitFor(() => c.cleared(), (ok) => ok === true, 'version change clears snapshot');
  await waitDetached(c.session, 'monitor detachment after version change');
  assert.equal(c.entry(active.id), null);
  assert.equal(c.readSample(active, active.version), null, 'old version scope cannot be read');
  assert.throws(
    () => readTicketQuality(c.store, c.actor, { action: 'quality', id: active.id, version: active.version }),
    { status: 404 }
  );

  // The previous host session is still pending stop, so a restart is refused.
  assert.throws(
    () => start(c.store, c.actor, reissued),
    (err) => err.status === 409 && /stop/.test(err.message),
    'restart is refused until the old host session is proven stopped'
  );
  const preservedOld = c.store.hostIntent(active.id);
  assert.ok(preservedOld, 'old host stop intent survives the version change');
  assert.equal(preservedOld.action, 'stop');
  assert.equal(preservedOld.version, oldStart.version);
  assert.equal(preservedOld.ownerId, oldStart.ownerId);
  assert.equal(preservedOld.sessionId, oldStart.sessionId);
  const stopped = c.store.confirmHost(confirmPayload(oldStart, 'stopped'));
  assert.equal(stopped.hostState, 'stopped');

  const restarted = start(c.store, c.actor, reissued);
  assert.equal(restarted.state, 'active');
  assert.ok(restarted.version > reissued.version);
  const newStart = c.store.hostIntent(restarted.id);
  assert.ok(newStart, 'trusted start intent exists for the new version');
  assert.equal(newStart.action, 'start');
  assert.notEqual(newStart.sessionId, oldStart.sessionId, 'new start binds a different server session id');
  assert.equal(c.cleared(), true, 'no stale sample remains before the new session attaches');
  assert.equal(c.readSample(restarted), null, 'new version starts without the stale sample');

  // A new desktop session instance binds the new server-issued session id.
  c.setSession(makeSession({ id: newStart.sessionId }));
  c.startHandle();
  await new Promise((resolve) => setTimeout(resolve, RUN_POLL_MS * 3));
  c.session.emit();
  assert.equal(c.cleared(), true, 'new start does not publish before host connection');
  assert.equal(c.session.listenerCount(), 1, 'no monitor attaches before the new host connection');
  const newConfirmed = c.store.confirmHost(confirmPayload(newStart, 'connected'));
  assert.equal(newConfirmed.hostState, 'connected');

  const newExpectedId = publicSessionId(
    c.site,
    c.actor.id,
    restarted.id,
    restarted.version,
    newStart.sessionId
  );
  await waitAttached(c.session, 'monitor attachment for the new version');
  assert.equal(c.readSample(restarted), null, 'new version starts without the stale sample');
  c.session.emit();

  const resumed = await waitFor(
    () => c.readSample(restarted),
    (sample) => sample !== null && sample.fps === 29,
    'sample for the new version'
  );
  assert.equal(resumed.sessionId, newExpectedId);
  assert.notEqual(resumed.sessionId, oldExpectedId);
  assert.equal(c.entry(active.id).version, restarted.version);
  assert.equal(c.entry(active.id).sessionId, newStart.sessionId, 'private snapshot keeps the new raw binding');
  assert.equal(c.snapshot().length, 1);
  assert.equal(c.readSample(active, active.version), null, 'old sample stays cleared after restart');
  assert.throws(
    () => readTicketQuality(c.store, c.actor, { action: 'quality', id: active.id, version: active.version }),
    { status: 404 }
  );

  // Revoking screen-view consent invalidates the active assignment.
  const revoked = issue(c.store, key, NO_VIEW);
  assert.equal(revoked.permissions.allowViewScreen, false);
  await waitFor(() => c.cleared(), (ok) => ok === true, 'consent revocation clears snapshot');
  await waitDetached(c.session, 'monitor detachment after consent revocation');
  assert.equal(c.entry(active.id), null);
  assert.equal(c.readSample(restarted, restarted.version), null);
  assert.throws(
    () => readTicketQuality(c.store, c.actor, { action: 'quality', id: active.id, version: restarted.version }),
    { status: 404 }
  );
});

test('clears when video stops or fps is unavailable, and republishes only fresh metrics after reconnect', async (t) => {
  const c = setup(t);
  const active = c.activate();
  c.startHandle();
  await waitAttached(c.session);
  c.session.emit();

  await waitFor(
    () => c.readSample(active),
    (sample) => sample !== null && sample.fps === 29,
    'initial sample before video interruption'
  );

  c.session.qualityEvidence.videoMode = 'idle';
  c.session.emit();
  await waitFor(() => c.cleared(), (ok) => ok === true, 'video idle clears sample');
  assert.equal(c.entry(active.id), null);
  assert.ok(c.session.listenerCount() >= 3, 'video idle keeps the child attached');

  c.session.qualityEvidence.videoMode = 'active';
  c.session.emit();
  await waitFor(
    () => c.readSample(active),
    (sample) => sample !== null && sample.fps === 29,
    'sample resumes after video returns'
  );

  c.session.qualityEvidence.presentedFps = null;
  c.session.emit();
  await waitFor(() => c.cleared(), (ok) => ok === true, 'missing presented fps clears sample');
  assert.equal(c.entry(active.id), null);

  c.session.qualityEvidence.presentedFps = 29;
  c.session.emit();
  await waitFor(
    () => c.readSample(active),
    (sample) => sample !== null && sample.fps === 29,
    'sample resumes after fps is reported'
  );

  // Disconnect drops the source and disposes the child.
  c.session.state = 'reconnecting';
  c.session.emit();
  await waitFor(() => c.cleared(), (ok) => ok === true, 'disconnect clears sample');
  await waitDetached(c.session, 'monitor detachment on disconnect');
  assert.equal(c.entry(active.id), null);

  // Reconnect with a new connection identity and fresh metrics.
  c.session.state = 'live';
  c.session.sid = 2;
  c.session.transportEpoch = 2;
  c.session.qualityConnection = 2;
  c.session.qualityEvidence = {
    presentedFps: 48,
    encoderCodec: 'h265',
    requestedFps: 30,
    requestedCodec: 'av1',
    videoMode: 'active',
  };
  c.session.stats = { rttMs: 77, width: 1280, height: 720 };
  c.session.emit();
  await waitAttached(c.session, 'monitor reattachment after reconnect');
  c.session.emit();

  const fresh = await waitFor(
    () => c.readSample(active),
    (sample) => sample !== null && sample.fps === 48 && sample.codec === 'h265',
    'fresh sample after reconnect'
  );
  assert.equal(
    fresh.sessionId,
    publicSessionId(c.site, c.actor.id, active.id, active.version, c.session.id)
  );
  assert.equal(fresh.fps, 48);
  assert.equal(fresh.codec, 'h265');
  assert.equal(fresh.rttMs, 77);
  assert.equal(fresh.width, 1280);
  assert.equal(fresh.height, 720);
  assert.deepEqual(fresh.target, { codec: 'av1', fps: 30 });
  assert.notEqual(fresh.rttMs, 10);
  assert.notEqual(fresh.width, 1920);
  assert.notEqual(fresh.codec, 'av1');
  assert.equal(c.entry(active.id).fps, 48);
  assert.equal(c.snapshot().length, 1);
});

test('store errors, duplicate or malformed tickets and missing session ids fail closed and clear stale samples', async (t) => {
  const c = setup(t);
  const active = c.activate();
  const serverSessionId = c.session.id;
  const expectedId = publicSessionId(
    c.site,
    c.actor.id,
    active.id,
    active.version,
    serverSessionId
  );
  const controlled = makeControlledStore(c.store);
  c.startHandle({ store: controlled });
  await waitAttached(c.session);
  c.session.emit();

  await waitFor(
    () => c.readSample(active),
    (sample) => sample !== null && sample.fps === 29,
    'initial sample before store failures'
  );

  controlled.setFail(true);
  await waitFor(() => c.cleared(), (ok) => ok === true, 'store error clears snapshot');
  await waitDetached(c.session, 'monitor detachment on store error');
  assert.equal(c.entry(active.id), null);
  assert.equal(c.readSample(active), null);

  controlled.setFail(false);
  await waitAttached(c.session, 'monitor reattachment after store recovery');
  c.session.emit();
  await waitFor(
    () => c.readSample(active),
    (sample) => sample !== null && sample.fps === 29,
    'sample republished after store recovery'
  );

  async function assertFailsClosed(label, { transform = null, confirm = null, missingConfirm = false } = {}) {
    controlled.setTransform(transform);
    controlled.setConfirm(confirm);
    controlled.setMissingConfirm(missingConfirm);
    await waitFor(() => c.cleared(), (ok) => ok === true, `${label} clears snapshot`);
    await waitDetached(c.session, `monitor detachment on ${label}`);
    assert.equal(c.entry(active.id), null, `${label} leaves no stale entry`);
    assert.equal(c.readSample(active), null, `${label} leaves no readable sample`);

    controlled.setTransform(null);
    controlled.setConfirm(null);
    controlled.setMissingConfirm(false);
    await waitAttached(c.session, `monitor reattachment after ${label}`);
    c.session.emit();
    await waitFor(
      () => c.readSample(active),
      (sample) => sample !== null && sample.fps === 29,
      `sample republished after ${label}`
    );
  }

  await assertFailsClosed('duplicate matches', {
    transform: (items) => [...items, ...items.map((item) => ({ ...item }))],
  });
  await assertFailsClosed('malformed ticket', {
    transform: (items) => items.map((item) => ({ ...item, version: 'not-a-version' })),
  });
  await assertFailsClosed('missing permissions', {
    transform: (items) => items.map((item) => ({ ...item, permissions: null })),
  });
  await assertFailsClosed('mismatched ticket session', {
    confirm: () => 'other-session',
  });
  await assertFailsClosed('missing confirmed session method', { missingConfirm: true });
  await assertFailsClosed('missing confirmed session proof', { confirm: () => null });
  await assertFailsClosed('empty confirmed session proof', { confirm: () => '' });
  await assertFailsClosed('invalid confirmed session proof', { confirm: () => 42 });
  await assertFailsClosed('throwing confirmed session proof', {
    confirm: () => { throw new Error('session proof unavailable'); },
  });

  c.session.id = '';
  c.session.emit();
  await waitFor(() => c.cleared(), (ok) => ok === true, 'missing session id clears snapshot');
  await waitDetached(c.session, 'monitor detachment on missing session id');
  assert.equal(c.entry(active.id), null);
  assert.equal(c.readSample(active), null);

  c.session.id = serverSessionId;
  c.session.emit();
  await waitAttached(c.session, 'monitor reattachment after session id returns');
  c.session.emit();
  const recovered = await waitFor(
    () => c.readSample(active),
    (sample) => sample !== null && sample.fps === 29 && sample.sessionId === expectedId,
    'sample republished after session id returns'
  );
  assert.equal(recovered.sessionId, expectedId);
});

test('ticketId pins authority to one active ticket among several owned tickets', async (t) => {
  const c = setup(t);
  const first = c.activate('customer-key-a');
  const firstSessionId = c.session.id;
  const second = c.activate('customer-key-b');
  const secondSessionId = c.session.id;
  assert.equal(first.state, 'active');
  assert.equal(second.state, 'active');
  assert.notEqual(firstSessionId, secondSessionId);

  // Without a pinned ticketId, two qualifying active tickets stay fail-closed.
  const ambiguousStore = makeControlledStore(c.store);
  ambiguousStore.setConfirm(() => secondSessionId);
  const unpinned = c.startHandle({ store: ambiguousStore });
  await new Promise((resolve) => setTimeout(resolve, RUN_POLL_MS * 4));
  c.session.emit();
  assert.equal(c.cleared(), true, 'ambiguous active tickets stay fail-closed');
  assert.equal(c.session.listenerCount(), 1, 'no monitor attaches while ambiguous');
  await unpinned.stop();

  // A pinned ticketId ignores both the other active ticket and malformed siblings.
  const controlled = makeControlledStore(c.store);
  controlled.setTransform((items) => [
    ...items,
    {
      id: 'malformed-sibling',
      state: 'active',
      ownerId: c.actor.id,
      site: c.site,
      permissions: VIEW_ONLY,
      version: 'not-a-version',
    },
  ]);
  c.startHandle({ store: controlled, ticketId: second.id });
  await waitAttached(c.session);
  c.session.emit();

  const expectedId = publicSessionId(
    c.site,
    c.actor.id,
    second.id,
    second.version,
    secondSessionId
  );
  const sample = await waitFor(
    () => c.readSample(second),
    (value) => value !== null && value.fps === 29,
    'sample for the pinned ticket'
  );
  assert.equal(sample.sessionId, expectedId);
  assert.equal(c.entry(second.id).version, second.version);
  assert.equal(c.entry(second.id).sessionId, secondSessionId, 'private snapshot keeps the raw binding');
  assert.equal(c.entry(first.id), null, 'other active ticket is not published');
  assert.equal(c.snapshot().length, 1);

  // Closing the pinned ticket fails closed even though the sibling stays active.
  const closed = c.store.advisor(c.actor, {
    action: 'close',
    id: second.id,
    version: second.version,
  }).ticket;
  assert.equal(closed.state, 'closed');
  await waitFor(() => c.cleared(), (ok) => ok === true, 'closing pinned ticket clears snapshot');
  await waitDetached(c.session, 'monitor detachment after pinned ticket closes');
  assert.equal(c.entry(second.id), null);
  assert.equal(c.readSample(second), null);
});

test('ticketId option is validated at creation', (t) => {
  const c = setup(t);
  const base = { store: c.store, actor: c.actor, session: c.session, dbPath: c.dbPath };
  for (const bad of ['', 'x'.repeat(1025), 42, null, {}]) {
    assert.throws(() => createTicketQualitySession({ ...base, ticketId: bad }), TypeError);
  }
  assert.equal(c.session.listenerCount(), 0, 'invalid options do not subscribe to the session');
});

test('polling detects missed session liveness and connection identity changes', async (t) => {
  const c = setup(t);
  const active = c.activate();
  c.startHandle();
  await waitAttached(c.session);
  c.session.emit();
  await waitFor(
    () => c.readSample(active),
    (sample) => sample !== null && sample.fps === 29,
    'initial sample before polled disconnect'
  );

  // Disconnect without emitting a session notification: polling notices.
  c.session.state = 'reconnecting';
  await waitFor(() => c.cleared(), (ok) => ok === true, 'polled disconnect clears snapshot');
  await waitDetached(c.session, 'monitor detachment on polled disconnect');
  assert.equal(c.entry(active.id), null);

  // Reconnect without emitting: polling reattaches the monitor.
  c.session.state = 'live';
  await waitAttached(c.session, 'monitor reattachment after polled reconnect');
  c.session.emit();
  await waitFor(
    () => c.readSample(active),
    (sample) => sample !== null && sample.fps === 29,
    'sample republished after polled reconnect'
  );

  // New connection identity without emitting: polling replaces the child.
  const subscribesBefore = c.session.subscribeCalls();
  c.session.sid = 2;
  c.session.transportEpoch = 2;
  c.session.qualityConnection = 2;
  await waitFor(
    () => c.session.subscribeCalls(),
    (count) => count > subscribesBefore,
    'child replacement on polled connection change'
  );
  c.session.emit();
  await waitFor(
    () => c.readSample(active),
    (sample) => sample !== null && sample.fps === 29,
    'sample continues after polled connection change'
  );
});

test('unrelated session events do not re-read the ticket store', async (t) => {
  const c = setup(t);
  const active = c.activate();
  const controlled = makeControlledStore(c.store);
  c.startHandle({ store: controlled, pollMs: 600000 });
  await waitAttached(c.session);
  c.session.emit();
  await waitFor(
    () => c.readSample(active),
    (sample) => sample !== null && sample.fps === 29,
    'initial sample before unrelated session events'
  );

  const before = controlled.calls;
  for (let i = 0; i < 5; i += 1) {
    c.session.stats.rttMs = 10 + i;
    c.session.qualityEvidence.presentedFps = 29;
    c.session.emit();
  }
  // The existing monitor rechecks authority through its own session and
  // presentation subscriptions (four store reads per event here). The
  // composition must not add a fifth ticket scan for unchanged session identity.
  assert.equal(
    controlled.calls - before,
    5 * 4,
    'unchanged session identity must not trigger an extra composition ticket scan'
  );
  const afterEvents = controlled.calls;
  await new Promise((resolve) => setTimeout(resolve, RUN_POLL_MS * 3));
  assert.equal(controlled.calls, afterEvents, 'no poll store reads before the poll interval elapses');

  // A connection identity change notifies and does re-read the store.
  c.session.sid = 2;
  c.session.transportEpoch = 2;
  c.session.qualityConnection = 2;
  c.session.emit();
  assert.ok(controlled.calls > before, 'connection identity change re-reads the store');
});

test('dispose clears the snapshot, stops polling and listeners, and settles after the child exits', async (t) => {
  const c = setup(t);
  const active = c.activate();
  const controlled = makeControlledStore(c.store);
  const { handle } = c.startHandle({ store: controlled });
  await waitAttached(c.session);
  c.session.emit();

  await waitFor(
    () => c.readSample(active),
    (sample) => sample !== null && sample.fps === 29,
    'initial sample before dispose'
  );
  assert.ok(controlled.calls > 0, 'store was polled or read');

  await within(handle.dispose(), 'session handle disposal');
  await within(handle.settled(), 'session handle settled');
  await waitFor(() => c.cleared(), (ok) => ok === true, 'dispose clears snapshot');
  assert.equal(c.entry(active.id), null);
  assert.equal(c.readSample(active), null);
  assert.equal(c.session.listenerCount(), 0, 'all session listeners released');

  const callsAtDispose = controlled.calls;
  await new Promise((resolve) => setTimeout(resolve, RUN_POLL_MS * 4));
  assert.equal(controlled.calls, callsAtDispose, 'store polling stopped');

  c.session.emit();
  await new Promise((resolve) => setTimeout(resolve, RUN_POLL_MS * 3));
  assert.equal(c.cleared(), true, 'stays cleared after session ticks');
  assert.equal(c.session.listenerCount(), 0);
  assert.equal(controlled.calls, callsAtDispose, 'store is not read after disposal');

  handle.refresh();
  await within(handle.dispose(), 'idempotent disposal');
  await within(handle.settled(), 'idempotent settled');
  assert.equal(controlled.calls, callsAtDispose, 'refresh after disposal does not poll the store');
});
