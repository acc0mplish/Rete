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

function makeSession(overrides = {}) {
  const listeners = new Set();
  const presentations = new Set();
  return {
    id: 'session-1', state: 'live', mode: 'desktop', kind: 'desktop',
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
  try {
    const { ticket: created } = store.customer({
      action: 'create', key: 'customer-key-1', topic: 'apple', name: 'Customer', note: 'Needs help',
    });
    const { ticket: claimed } = store.advisor(actor, { action: 'claim', id: created.id, version: created.version });
    const { ticket: issued } = store.customer({
      action: 'issue', key: 'customer-key-1',
      permissions: { allowViewScreen: true, allowMouseKeyboard: false, allowFileClipboard: false, enablePrivacyScreen: false },
    });
    const { ticket: started } = store.advisor(actor, { action: 'start', id: claimed.id, version: issued.version });
    active = started;
  } finally { store.close(); }
  assert.equal(active.state, 'active');
  for (const name of fs.readdirSync(root)) {
    if (name.startsWith('tickets.sqlite')) fs.chmodSync(path.join(root, name), 0o600);
  }
  const previousFile = process.env.RETE_SUPPORT_QUALITY_FILE;
  process.env.RETE_SUPPORT_QUALITY_FILE = file;
  const session = makeSession();
  const authority = makeCell(true);
  const scope = { ticketId: active.id, version: active.version, ownerId, site, sessionId: 'session-1' };
  const source = makeCell({ session, authority, scope });
  const stops = [];
  const c = {
    dbPath, file, actor, session, authority, scope, source,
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
  assert.equal(first.ticketId, c.scope.ticketId);
  assert.equal(first.version, c.scope.version);
  assert.equal(first.ownerId, c.actor.id);
  assert.equal(first.site, 'site-1');
  assert.equal(first.sessionId, 'session-1');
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
  assert.equal(resumed.sessionId, 'session-1');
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
  const session2 = makeSession({
    id: 'session-2', qualityConnection: 2, transportEpoch: 2, sid: 2,
    stats: { rttMs: 77, width: 1280, height: 720 },
    qualityEvidence: {
      presentedFps: 48, encoderCodec: 'h264', requestedFps: 30,
      requestedCodec: 'av1', videoMode: 'active',
    },
  });
  const scope2 = { ...c.scope, sessionId: 'session-2' };
  let stale = null;
  const timer = setInterval(() => {
    const entry = c.entry();
    if (entry && entry.sessionId === 'session-2' && (
      entry.fps === 29 || entry.rttMs === 10 || entry.codec === 'av1'
      || entry.width === 1920 || entry.height === 1080
      || entry.target?.codec === 'h264' || entry.target?.fps === 60
    )) stale = entry;
  }, 5);
  try {
    c.source.set({ session: session2, authority: c.authority, scope: scope2 });
    const second = await waitFor(emitAndRead(session2, c.entry), (e) => e !== null && e.sessionId === 'session-2', 'replacement sample');
    assert.equal(second.ticketId, c.scope.ticketId);
    assert.equal(second.version, c.scope.version);
    assert.equal(second.ownerId, c.actor.id);
    assert.equal(second.site, 'site-1');
    assert.equal(second.sessionId, 'session-2');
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
    assert.equal(steady.sessionId, 'session-2');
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
  assert.equal(kept.sessionId, 'session-1');
  c.authority.set(false);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(c.entry()?.fps, 31, 'old authority revoke does not withdraw');
  assert.equal(c.snapshot().length, 1);
  // Same id, sid, qualityConnection and transportEpoch; only presented fps changes.
  const session2 = makeSession({
    qualityEvidence: {
      presentedFps: 52, encoderCodec: 'av1', requestedFps: 60,
      requestedCodec: 'h264', videoMode: 'active',
    },
  });
  c.source.set({ session: session2, authority: authority2, scope: c.scope });
  const next = await waitFor(emitAndRead(session2, c.entry), (e) => e !== null && e.fps === 52, 'new session fps published');
  assert.equal(next.sessionId, 'session-1');
  await waitFor(() => c.session.listenerCount(), (n) => n === 0, 'old session detached');
  assert.ok(session2.listenerCount() > 0, 'new session attached');
  c.session.emit();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(c.entry()?.fps, 52, 'old session emit does not republish');
  assert.equal(c.snapshot().length, 1, 'only new session entry published');
});
