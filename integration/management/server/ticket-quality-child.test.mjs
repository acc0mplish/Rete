import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openTicketStore } from './ticket-store.mjs';
import { attachQualityChild } from './ticket-quality-child.mjs';

const WAIT_MS = 8000;
const POLL_MS = 20;

async function waitFor(read, accept, label, timeout = WAIT_MS) {
  const deadline = Date.now() + timeout;
  let last;
  for (;;) {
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
  assert.equal(intent.id, ticket.id);
  assert.equal(intent.version, ticket.version);
  assert.equal(intent.ownerId, ticket.ownerId);
  const confirmed = store.confirmHost(confirmPayload(intent, 'connected'));
  assert.equal(confirmed.hostState, 'connected');
  return intent;
}

function setup(t) {
  // The child validates canonical, private paths, so use the real temp path.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rete-quality-child-')));
  const dbPath = path.join(root, 'tickets.sqlite');
  const file = path.join(root, 'quality.json');
  const site = 'site-1';
  const ownerId = 'actor-1';
  const actor = { id: ownerId, site };

  const store = openTicketStore({ filename: dbPath, site });
  let active;
  let sessionId;
  try {
    const { ticket: created } = store.customer({
      action: 'create',
      key: 'customer-key-1',
      topic: 'apple',
      name: 'Customer',
      note: 'Needs help',
    });
    const { ticket: claimed } = store.advisor(actor, {
      action: 'claim',
      id: created.id,
      version: created.version,
    });
    const { ticket: issued } = store.customer({
      action: 'issue',
      key: 'customer-key-1',
      permissions: {
        allowViewScreen: true,
        allowMouseKeyboard: false,
        allowFileClipboard: false,
        enablePrivacyScreen: false,
      },
    });
    const { ticket: started } = store.advisor(actor, {
      action: 'start',
      id: claimed.id,
      version: issued.version,
    });
    active = started;
    const intent = confirmConnected(store, active);
    sessionId = intent.sessionId;
  } finally {
    store.close();
  }
  assert.equal(active.state, 'active');
  assert.ok(sessionId, 'confirmed host session id was issued');
  for (const name of fs.readdirSync(root)) {
    if (name.startsWith('tickets.sqlite')) fs.chmodSync(path.join(root, name), 0o600);
  }

  const previousFile = process.env.RETE_SUPPORT_QUALITY_FILE;
  process.env.RETE_SUPPORT_QUALITY_FILE = file;

  // Remote session and authority are the only mocked collaborators.
  const sessionListeners = new Set();
  const presentationListeners = new Set();
  const session = {
    id: sessionId,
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
    subscribe(listener) {
      sessionListeners.add(listener);
      return () => sessionListeners.delete(listener);
    },
    subscribePresentation(listener) {
      presentationListeners.add(listener);
      return () => presentationListeners.delete(listener);
    },
  };
  const emitSample = () => {
    for (const listener of Array.from(sessionListeners)) listener();
    for (const listener of Array.from(presentationListeners)) listener();
  };

  let authorized = true;
  const authorityListeners = new Set();
  const authority = {
    getSnapshot: () => authorized,
    subscribe(listener) {
      authorityListeners.add(listener);
      return () => authorityListeners.delete(listener);
    },
    set(next) {
      authorized = next;
      for (const listener of Array.from(authorityListeners)) listener();
    },
  };

  const stops = [];
  const c = {
    dbPath,
    file,
    actor,
    sessionId,
    session,
    authority,
    emitSample,
    scope: { ticketId: active.id, version: active.version, ownerId, site, sessionId },
    snapshot: () => readSnapshot(file),
    entry() {
      const snapshot = readSnapshot(file);
      if (snapshot === null) return null;
      const matches = snapshot.filter((item) => item && item.ticketId === active.id);
      return matches.length === 1 ? matches[0] : null;
    },
    cleared() {
      const snapshot = readSnapshot(file);
      if (snapshot === null) return !fs.existsSync(file);
      return snapshot.length === 0;
    },
    start(scope = c.scope) {
      const handle = attachQualityChild({ session, authority, scope, dbPath });
      let disposed = false;
      const stop = async () => {
        if (!disposed) {
          disposed = true;
          await handle.dispose();
        }
        return within(handle.done, 'child exit');
      };
      stops.push(() => stop().catch(() => {}));
      return { handle, stop };
    },
  };

  t.after(async () => {
    for (const stop of stops.reverse()) await stop();
    if (previousFile === undefined) delete process.env.RETE_SUPPORT_QUALITY_FILE;
    else process.env.RETE_SUPPORT_QUALITY_FILE = previousFile;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return c;
}

test('presents samples through the real child, follows changes, clears on disposal and exits cleanly', async (t) => {
  const c = setup(t);
  const { handle, stop } = c.start();
  c.emitSample();

  const first = await waitFor(
    () => c.entry(),
    (entry) => entry !== null && entry.fps === 29,
    'initial presented sample'
  );
  assert.equal(c.scope.sessionId, c.sessionId);
  assert.equal(c.session.id, c.sessionId);
  assert.equal(first.ticketId, c.scope.ticketId);
  assert.equal(first.version, c.scope.version);
  assert.equal(first.ownerId, c.actor.id);
  assert.equal(first.site, 'site-1');
  assert.equal(first.sessionId, c.sessionId);
  assert.equal(first.codec, 'av1');
  assert.equal(first.rttMs, 10);
  assert.equal(first.lossPermille, null);
  assert.equal(first.width, 1920);
  assert.equal(first.height, 1080);
  assert.deepEqual(first.target, { codec: 'h264', fps: 60 });
  assert.ok(Number.isSafeInteger(first.observedAt) && first.observedAt > 0);
  assert.deepEqual(Object.keys(first).sort(), [
    'codec', 'fps', 'height', 'lossPermille', 'observedAt', 'ownerId', 'rttMs',
    'sessionId', 'site', 'target', 'ticketId', 'version', 'width',
  ]);

  c.session.qualityEvidence.presentedFps = 24;
  c.session.qualityEvidence.requestedFps = 45;
  c.session.stats.rttMs = 42;
  c.emitSample();
  const changed = await waitFor(
    () => c.entry(),
    (entry) => entry !== null && entry.fps === 24 && entry.target?.fps === 45,
    'changed sample'
  );
  assert.equal(changed.rttMs, 42);
  assert.equal(changed.codec, 'av1');
  assert.deepEqual(changed.target, { codec: 'h264', fps: 45 });
  assert.ok(changed.observedAt >= first.observedAt);
  assert.equal(c.snapshot().length, 1, 'single entry for the single actor and ticket');

  c.authority.set(false);
  await waitFor(() => c.cleared(), (ok) => ok === true, 'withdrawal on authority loss');
  c.authority.set(true);
  c.emitSample();
  await waitFor(
    () => c.entry(),
    (entry) => entry !== null && entry.fps === 24 && entry.rttMs === 42,
    'republish after authority returns'
  );

  c.session.qualityEvidence.videoMode = 'idle';
  c.emitSample();
  await waitFor(() => c.cleared(), (ok) => ok === true, 'withdrawal when video stops');
  c.session.qualityEvidence.videoMode = 'active';
  c.emitSample();
  await waitFor(
    () => c.entry(),
    (entry) => entry !== null && entry.fps === 24,
    'publish after video resumes'
  );

  await stop();
  const clean = await within(handle.done, 'child exit');
  assert.equal(clean, true, 'child exits cleanly');
  await waitFor(() => c.cleared(), (ok) => ok === true, 'clear on disposal');
});

test('out-of-scope session exits without requiring manual disposal', async (t) => {
  const c = setup(t);
  const { handle, stop } = c.start({ ...c.scope, sessionId: `${c.sessionId}-other` });
  assert.notEqual(`${c.sessionId}-other`, c.session.id);
  c.emitSample();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(c.entry(), null);
  const snapshot = c.snapshot();
  if (snapshot !== null) assert.deepEqual(snapshot, []);

  assert.equal(await within(handle.done, 'child exit'), true);
  await stop();
  assert.equal(c.entry(), null);
  assert.equal(c.cleared(), true);
});

test('a live session ends and clears on permanent session identity change, not on temporary video suspension', async (t) => {
  const c = setup(t);
  const { handle, stop } = c.start();
  let exited = false;
  handle.done.then(() => { exited = true; }, () => { exited = true; });
  c.emitSample();

  await waitFor(() => c.entry(), (entry) => entry !== null && entry.fps === 29, 'initial presented sample');

  c.session.qualityEvidence.videoMode = 'idle';
  c.emitSample();
  await waitFor(() => c.cleared(), (ok) => ok === true, 'withdrawal during video suspension');
  assert.equal(exited, false, 'video suspension is not terminal');

  c.session.qualityEvidence.videoMode = 'active';
  c.emitSample();
  await waitFor(() => c.entry(), (entry) => entry !== null && entry.fps === 29, 'publish after video resumes');
  assert.equal(exited, false, 'resumed video keeps the child alive');

  // Notify the child's actual subscribers; no manual dispose.
  const nextSessionId = `${c.sessionId}-next`;
  assert.notEqual(nextSessionId, c.sessionId);
  c.session.id = nextSessionId;
  c.emitSample();
  assert.equal(await within(handle.done, 'child exit on session identity change'), true);
  await waitFor(() => c.cleared(), (ok) => ok === true, 'clear on session identity change');
  await stop();
  assert.equal(c.entry(), null);
});
