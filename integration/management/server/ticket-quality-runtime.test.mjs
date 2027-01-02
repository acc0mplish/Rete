import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openTicketStore } from './ticket-store.mjs';
import { watchTicketQuality } from './ticket-quality-runtime.mjs';

const WAIT_MS = 8000;
const POLL_MS = 20;

async function waitFor(read, accept, label, timeout = WAIT_MS) {
  const deadline = Date.now() + timeout;
  for (;;) {
    let last;
    try { last = read(); } catch { last = undefined; }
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

function readSnapshot(file) { try { const parsed = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(parsed) ? parsed : null; } catch { return null; } }

const VIEW_ONLY = Object.freeze({
  allowViewScreen: true,
  allowMouseKeyboard: false,
  allowFileClipboard: false,
  enablePrivacyScreen: false,
});

function makeSession(overrides = {}) {
  if (typeof overrides.id !== 'string' || overrides.id.length === 0) {
    throw new TypeError('makeSession requires an explicit session id');
  }
  const listeners = new Set();
  const presentations = new Set();
  return {
    id: overrides.id,
    state: 'live', mode: 'desktop', kind: 'desktop',
    qualityConnection: 1, transportEpoch: 1, sid: 1,
    stats: { rttMs: 10, width: 1920, height: 1080 },
    qualityEvidence: {
      presentedFps: 29, encoderCodec: 'av1', requestedFps: 60,
      requestedCodec: 'h264', videoMode: 'active',
    },
    ...overrides,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    subscribePresentation(listener) { presentations.add(listener); return () => presentations.delete(listener); },
    emit() {
      for (const listener of Array.from(listeners)) listener();
      for (const listener of Array.from(presentations)) listener();
    },
    listenerCount: () => listeners.size + presentations.size,
  };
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

function claim(store, actor, ticket) {
  return store.advisor(actor, {
    action: 'claim',
    id: ticket.id,
    version: ticket.version,
  }).ticket;
}

function issue(store, key, permissions) {
  return store.customer({ action: 'issue', key, permissions }).ticket;
}

function start(store, actor, ticket) {
  return store.advisor(actor, {
    action: 'start',
    id: ticket.id,
    version: ticket.version,
  }).ticket;
}

function makeCell(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    set(next) {
      value = next;
      for (const listener of Array.from(listeners)) listener();
    },
    listenerCount: () => listeners.size,
  };
}

function emitAndRead(session, read) {
  return () => { session.emit(); return read(); };
}

function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rete-quality-runtime-')));
  const dbPath = path.join(root, 'tickets.sqlite');
  const file = path.join(root, 'quality.json');
  const site = 'site-1', ownerId = 'actor-1';
  const actor = { id: ownerId, site };
  const store = openTicketStore({ filename: dbPath, site });
  let active;
  let intent;
  try {
    const { ticket: created } = store.customer({
      action: 'create', key: 'customer-key-1', topic: 'apple', name: 'Customer', note: 'Needs help',
    });
    const claimed = claim(store, actor, created);
    const issued = issue(store, 'customer-key-1', VIEW_ONLY);
    active = start(store, actor, issued);
    assert.equal(active.state, 'active');
    assert.ok(active.version > claimed.version);
    intent = confirmConnected(store, active);
  } finally { store.close(); }
  assert.equal(active.state, 'active');
  assert.ok(intent.sessionId, 'confirmed host session id was issued');
  for (const name of fs.readdirSync(root)) {
    if (name.startsWith('tickets.sqlite')) fs.chmodSync(path.join(root, name), 0o600);
  }
  const previousFile = process.env.RETE_SUPPORT_QUALITY_FILE;
  process.env.RETE_SUPPORT_QUALITY_FILE = file;
  const sessionId = intent.sessionId;
  const session = makeSession({ id: sessionId });
  const authority = makeCell(true);
  const scope = { ticketId: active.id, version: active.version, ownerId, site, sessionId };
  const source = makeCell({ session, authority, scope });
  const stops = [];
  const reopenedStores = [];
  const c = {
    dbPath, file, site, actor, sessionId, session, authority, scope, source,
    ticket: active,
    startIntent: intent,
    openStore() {
      const handle = openTicketStore({ filename: dbPath, site });
      reopenedStores.push(handle);
      return handle;
    },
    entry() {
      const snapshot = readSnapshot(file);
      if (snapshot === null) return null;
      const matches = snapshot.filter((item) => item && item.ticketId === active.id);
      return matches.length === 1 ? matches[0] : null;
    },
    snapshot: () => readSnapshot(file),
    cleared() {
      const snapshot = readSnapshot(file);
      if (snapshot === null) return !fs.existsSync(file);
      return snapshot.length === 0;
    },
    watch() {
      const handle = watchTicketQuality({ source, dbPath });
      let disposed = false;
      const stop = async () => {
        if (disposed) return;
        disposed = true;
        await within(handle.dispose(), 'runtime disposal');
        await within(handle.settled(), 'runtime settled');
      };
      stops.push(() => stop().catch(() => {}));
      return { handle, stop };
    },
  };
  t.after(async () => {
    for (const stop of stops.reverse()) await stop();
    for (const handle of reopenedStores.reverse()) {
      try { handle.close(); } catch { /* Store teardown is best effort. */ }
    }
    if (previousFile === undefined) delete process.env.RETE_SUPPORT_QUALITY_FILE;
    else process.env.RETE_SUPPORT_QUALITY_FILE = previousFile;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return c;
}

test('publishes initial sample, clears on revoke, resumes on regrant and clears on null source', async (t) => {
  const c = setup(t);
  const runtime = c.watch();
  assert.ok(c.source.listenerCount() > 0, 'watches source');
  const first = await waitFor(emitAndRead(c.session, c.entry), (e) => e !== null && e.fps === 29, 'initial sample publication');
  assert.equal(c.scope.sessionId, c.sessionId);
  assert.equal(c.session.id, c.sessionId);
  assert.equal(first.ticketId, c.scope.ticketId);
  assert.equal(first.version, c.scope.version);
  assert.equal(first.ownerId, c.actor.id);
  assert.equal(first.site, 'site-1');
  assert.equal(first.sessionId, c.sessionId);
  assert.equal(first.codec, 'av1');
  assert.equal(first.rttMs, 10);
  assert.equal(first.width, 1920);
  assert.equal(first.height, 1080);
  assert.deepEqual(first.target, { codec: 'h264', fps: 60 });
  c.authority.set(false);
  await waitFor(() => c.cleared(), (ok) => ok === true, 'revoke clears');
  assert.equal(c.entry(), null);
  assert.ok(c.source.listenerCount() > 0, 'still watches source after revoke');
  c.authority.set(true);
  const resumed = await waitFor(emitAndRead(c.session, c.entry), (e) => e !== null && e.fps === 29 && e.rttMs === 10, 'regrant resumes');
  assert.equal(resumed.sessionId, c.sessionId);
  assert.equal(c.snapshot().length, 1);
  c.source.set(null);
  await waitFor(() => c.cleared(), (ok) => ok === true, 'null source clears');
  assert.equal(c.entry(), null);
  await waitFor(() => c.session.listenerCount(), (n) => n === 0, 'session subscriptions released on null');
  assert.equal(c.authority.listenerCount(), 0, 'authority subscription released on null');
  assert.ok(c.source.listenerCount() > 0, 'still watches source after null');
  c.session.emit();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(c.entry(), null, 'no republish after null');
  await runtime.stop();
});
test('immediate null source after watch suppresses stale-authority sample and clears snapshot', async (t) => {
  const c = setup(t);
  const runtime = c.watch();
  c.source.set(null);
  assert.equal(c.authority.getSnapshot(), true, 'old authority still grants');
  c.session.emit();
  assert.equal(c.entry(), null, 'no sample published before watcher reconciles null source');
  await waitFor(() => c.cleared(), (ok) => ok === true, 'immediate null source clears');
  assert.equal(c.snapshot()?.length ?? 0, 0, 'snapshot clears after immediate null source');
  assert.equal(c.entry(), null, 'no entry after immediate null source');
  await waitFor(() => c.session.listenerCount(), (n) => n === 0, 'session subscriptions released on immediate null');
  assert.equal(c.authority.listenerCount(), 0, 'authority subscription released on immediate null');
  assert.ok(c.source.listenerCount() > 0, 'still watches source after immediate null');
  c.session.emit();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(c.entry(), null, 'no sample after settle while old authority still grants');
  assert.equal(c.authority.getSnapshot(), true);
  await runtime.stop();
});
test('session replacement publishes only the new session metrics and releases the old child', async (t) => {
  const c = setup(t);
  c.watch();
  await waitFor(emitAndRead(c.session, c.entry), (e) => e !== null && e.fps === 29, 'initial sample before replacement');

  // Prove the old host session stopped, refresh consent and version, then
  // confirm a distinct new start bound to a new server-issued session id.
  const store = c.openStore();
  const oldIntent = c.startIntent;
  assert.equal(oldIntent.action, 'start');
  assert.equal(oldIntent.sessionId, c.sessionId);
  const stopped = store.confirmHost(confirmPayload(oldIntent, 'stopped'));
  assert.equal(stopped.hostState, 'stopped');
  assert.equal(stopped.state, 'assigned');

  const refreshed = issue(store, 'customer-key-1', VIEW_ONLY);
  assert.ok(refreshed.version > c.ticket.version);
  assert.equal(refreshed.permissions.allowViewScreen, true);
  assert.equal(refreshed.ownerId, c.actor.id);

  const restarted = start(store, c.actor, refreshed);
  assert.equal(restarted.state, 'active');
  assert.ok(restarted.version > refreshed.version);
  const newIntent = confirmConnected(store, restarted);
  const newSessionId = newIntent.sessionId;
  assert.ok(newSessionId);
  assert.notEqual(newSessionId, c.sessionId, 'new start binds a distinct server session id');

  const session2 = makeSession({
    id: newSessionId,
    qualityConnection: 2, transportEpoch: 2, sid: 2,
    stats: { rttMs: 77, width: 1280, height: 720 },
    qualityEvidence: {
      presentedFps: 48, encoderCodec: 'h264', requestedFps: 30,
      requestedCodec: 'av1', videoMode: 'active',
    },
  });
  const scope2 = {
    ticketId: restarted.id,
    version: restarted.version,
    ownerId: c.actor.id,
    site: c.site,
    sessionId: newSessionId,
  };
  let stale = null;
  const timer = setInterval(() => {
    const entry = c.entry();
    if (entry && entry.sessionId === newSessionId && (
      entry.fps === 29 || entry.rttMs === 10 || entry.codec === 'av1'
      || entry.width === 1920 || entry.height === 1080
      || entry.target?.codec === 'h264' || entry.target?.fps === 60
      || entry.version !== restarted.version
    )) stale = entry;
  }, 5);
  try {
    c.source.set({ session: session2, authority: c.authority, scope: scope2 });
    const second = await waitFor(
      emitAndRead(session2, c.entry),
      (e) => e !== null && e.sessionId === newSessionId && e.version === restarted.version,
      'replacement sample'
    );
    assert.equal(second.ticketId, restarted.id);
    assert.equal(second.version, restarted.version);
    assert.equal(second.ownerId, c.actor.id);
    assert.equal(second.site, 'site-1');
    assert.equal(second.sessionId, newSessionId);
    assert.equal(second.fps, 48);
    assert.equal(second.codec, 'h264');
    assert.equal(second.rttMs, 77);
    assert.equal(second.width, 1280); assert.equal(second.height, 720);
    assert.deepEqual(second.target, { codec: 'av1', fps: 30 });
    await waitFor(() => c.session.listenerCount(), (n) => n === 0, 'old session subscriptions released');
    c.session.emit();
    await new Promise((resolve) => setTimeout(resolve, 150));
    const steady = c.entry();
    assert.ok(steady, 'replacement entry remains published');
    assert.equal(steady.sessionId, newSessionId);
    assert.equal(steady.version, restarted.version);
    assert.equal(steady.fps, 48);
    assert.equal(steady.rttMs, 77);
    assert.deepEqual(steady.target, { codec: 'av1', fps: 30 });
    assert.equal(c.snapshot().length, 1, 'single entry after replacement');
    assert.equal(stale, null, 'new session never showed old metrics');
  } finally {
    clearInterval(timer);
  }
});
test('dispose clears publication and releases source, session and authority subscribers', async (t) => {
  const c = setup(t);
  const runtime = c.watch();
  await waitFor(emitAndRead(c.session, c.entry), (e) => e !== null && e.fps === 29, 'initial sample publication');
  assert.ok(c.source.listenerCount() > 0 && c.session.listenerCount() > 0 && c.authority.listenerCount() > 0);
  await runtime.stop();
  assert.equal(c.source.listenerCount(), 0, 'source subscriber released');
  assert.equal(c.session.listenerCount(), 0, 'session subscribers released');
  assert.equal(c.authority.listenerCount(), 0, 'authority subscriber released');
  await waitFor(() => c.cleared(), (ok) => ok === true, 'clear on disposal');
  c.source.set(null);
  c.session.emit();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(c.entry(), null, 'stays cleared after disposal');
});
test('replacing authority or session object detaches old subscriptions and publishes only the new source', async (t) => {
  const c = setup(t);
  const runtime = c.watch();
  await waitFor(emitAndRead(c.session, c.entry), (e) => e !== null && e.fps === 29, 'initial sample');
  const authority2 = makeCell(true);
  c.source.set({ session: c.session, authority: authority2, scope: c.scope });
  await within(runtime.handle.settled(), 'authority replacement settled');
  await waitFor(() => c.authority.listenerCount(), (n) => n === 0, 'old authority detached');
  await waitFor(() => authority2.listenerCount(), (n) => n > 0, 'new authority attached');
  c.session.qualityEvidence.presentedFps = 31;
  const kept = await waitFor(emitAndRead(c.session, c.entry), (e) => e !== null && e.fps === 31, 'republish under new authority');
  assert.equal(kept.sessionId, c.sessionId);
  c.authority.set(false);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(c.entry()?.fps, 31, 'old authority revoke does not withdraw');
  assert.equal(c.snapshot().length, 1);
  // Same id, sid, qualityConnection and transportEpoch; only presented fps changes.
  const session2 = makeSession({
    id: c.sessionId,
    qualityEvidence: {
      presentedFps: 52, encoderCodec: 'av1', requestedFps: 60,
      requestedCodec: 'h264', videoMode: 'active',
    },
  });
  c.source.set({ session: session2, authority: authority2, scope: c.scope });
  const next = await waitFor(emitAndRead(session2, c.entry), (e) => e !== null && e.fps === 52, 'new session fps published');
  assert.equal(next.sessionId, c.sessionId);
  await waitFor(() => c.session.listenerCount(), (n) => n === 0, 'old session detached');
  assert.ok(session2.listenerCount() > 0, 'new session attached');
  c.session.emit();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(c.entry()?.fps, 52, 'old session emit does not republish');
  assert.equal(c.snapshot().length, 1, 'only new session entry published');
});
