import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createQualityPublisher, readTicketQuality } from './ticket-quality.mjs';
import { attachTicketMonitor } from './ticket-monitor.mjs';

function publicSessionId({
  site = 'site-1',
  ownerId = 'actor-1',
  ticketId = 'ticket-1',
  version = 4,
  sessionId = 'session-1',
} = {}) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([
      'ticket-quality-v1',
      site,
      ownerId,
      ticketId,
      version,
      sessionId,
    ]))
    .digest('hex');
}

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rete-ticket-monitor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'quality.json');
  const previousQualityFile = process.env.RETE_SUPPORT_QUALITY_FILE;
  process.env.RETE_SUPPORT_QUALITY_FILE = file;
  t.after(() => {
    if (previousQualityFile === undefined) delete process.env.RETE_SUPPORT_QUALITY_FILE;
    else process.env.RETE_SUPPORT_QUALITY_FILE = previousQualityFile;
  });
  const publisher = createQualityPublisher(file, Date.now);
  const viewer = { id: 'actor-1', site: 'site-1' };
  const scope = { ticketId: 'ticket-1', version: 4, ownerId: 'actor-1', site: 'site-1', sessionId: 'session-1' };
  const ticket = { id: 'ticket-1', state: 'active', version: 4, ownerId: 'actor-1', sessionId: 'session-1', permissions: { allowViewScreen: true } };
  const storeState = { items: [ticket], calls: 0, fail: false, confirmedCalls: 0 };
  const store = {
    advisor(actor, query) {
      storeState.calls += 1; storeState.lastActor = actor; storeState.lastQuery = query;
      if (storeState.fail) throw new Error('store unavailable');
      return { items: storeState.items };
    },
    confirmedSession(actor, ticketId, version) {
      storeState.confirmedCalls += 1;
      storeState.lastConfirmedActor = actor;
      if (!actor || actor.site !== 'site-1') return null;
      const matches = storeState.items.filter((item) => (
        item &&
        item.id === ticketId &&
        item.state === 'active' &&
        item.ownerId === actor.id &&
        item.version === version
      ));
      if (matches.length !== 1) return null;
      return matches[0].sessionId ?? null;
    },
  };
  const sessionListeners = new Set();
  const presentationListeners = new Set();
  const session = {
    id: 'session-1', state: 'live', mode: 'desktop', kind: 'desktop',
    qualityConnection: 1, transportEpoch: 1, sid: 1,
    stats: { rttMs: 10, width: 1920, height: 1080 },
    qualityEvidence: { presentedFps: 29, encoderCodec: 'av1', requestedFps: 60, requestedCodec: 'h264', videoMode: 'active' },
    subscribe(listener) { sessionListeners.add(listener); return () => sessionListeners.delete(listener); },
    subscribePresentation(listener) { presentationListeners.add(listener); return () => presentationListeners.delete(listener); },
  };
  const emitSample = () => {
    for (const listener of Array.from(sessionListeners)) listener();
    for (const listener of Array.from(presentationListeners)) listener();
  };
  let authorized = true;
  const authorityListeners = new Set();
  const authority = {
    getSnapshot: () => authorized,
    subscribe(listener) { authorityListeners.add(listener); return () => authorityListeners.delete(listener); },
    set(next) { authorized = next; for (const listener of Array.from(authorityListeners)) listener(); },
    listenerCount: () => authorityListeners.size,
  };
  const read = () => readTicketQuality(store, viewer, { action: 'quality', id: 'ticket-1', version: 4 });
  const hasEntry = () => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')).some((entry) => entry.ticketId === 'ticket-1'); }
    catch { return false; }
  };
  return { publisher, scope, ticket, storeState, store, session, emitSample, authority, read, hasEntry };
}

test('publishes real samples and withdraws on authority handoff', (t) => {
  const c = setup(t);
  const actor = { id: 'actor-1', site: 'site-1' };
  const scope = { ...c.scope };
  const monitor = attachTicketMonitor({ store: c.store, actor, scope, session: c.session, authority: c.authority, publisher: c.publisher });
  t.after(() => monitor.dispose());
  // Later caller mutation must not widen the captured actor or scope.
  actor.id = 'intruder'; actor.site = 'elsewhere'; scope.version = 99; scope.ticketId = 'other'; scope.ownerId = 'intruder'; scope.sessionId = 'other';
  assert.equal(c.read().sample, null);
  c.emitSample();
  const sample = c.read().sample;
  assert.ok(sample, 'live sample should be readable');
  assert.equal(sample.sessionId, publicSessionId());
  assert.notEqual(sample.sessionId, 'session-1');
  assert.ok(!JSON.stringify(sample).includes('session-1'));
  assert.equal(sample.codec, 'av1');
  assert.equal(sample.fps, 29);
  assert.equal(sample.rttMs, 10);
  assert.equal(sample.lossPermille, null);
  assert.equal(sample.width, 1920);
  assert.equal(sample.height, 1080);
  assert.deepEqual(sample.target, { codec: 'h264', fps: 60 });
  c.session.qualityEvidence.requestedFps = 45;
  c.session.qualityEvidence.presentedFps = 24;
  c.emitSample();
  const updated = c.read().sample;
  assert.equal(updated.fps, 24);
  assert.equal(updated.target.fps, 45);
  assert.equal(updated.sessionId, publicSessionId());
  assert.equal(c.storeState.lastActor.id, 'actor-1');
  assert.equal(c.storeState.lastQuery.action, 'list');
  assert.equal(c.storeState.lastConfirmedActor.id, 'actor-1');
  assert.equal(c.storeState.lastConfirmedActor.site, 'site-1');
  c.authority.set(false);
  assert.equal(c.read().sample, null, 'handoff stops reads');
  assert.equal(c.hasEntry(), false, 'handoff withdraws the published entry');
});

test('fails closed on ambiguous ticket, disappearance, store errors and dispose', (t) => {
  const c = setup(t);
  const monitor = attachTicketMonitor({ store: c.store, actor: { id: 'actor-1', site: 'site-1' }, scope: c.scope, session: c.session, authority: c.authority, publisher: c.publisher });
  t.after(() => monitor.dispose());
  c.storeState.items = [c.ticket, { ...c.ticket }];
  c.emitSample();
  assert.throws(() => c.read(), { status: 404 });
  c.storeState.items = [c.ticket];
  c.authority.set(true);
  c.emitSample();
  assert.ok(c.read().sample, 'single active ticket publishes');
  c.storeState.items = [{ ...c.ticket, state: 'closed' }];
  c.authority.set(true);
  assert.throws(() => c.read(), { status: 404 });
  assert.equal(c.hasEntry(), false, 'disappearance withdraws the entry');
  c.storeState.items = [c.ticket];
  c.authority.set(true);
  c.emitSample();
  assert.ok(c.read().sample, 'reappeared ticket republishes');
  c.storeState.fail = true;
  c.authority.set(true);
  assert.throws(() => c.read(), { status: 404 });
  assert.equal(c.hasEntry(), false, 'store failure withdraws the entry');
  monitor.dispose();
  c.storeState.fail = false;
  c.authority.set(true);
  c.emitSample();
  assert.equal(c.read().sample, null, 'disposed monitor does not republish');
  assert.equal(c.authority.listenerCount(), 0, 'authority subscription released');
});

test('rejects a session that does not match the captured scope', (t) => {
  const c = setup(t);
  const session = { ...c.session, id: 'other-session' };
  const scope = { ...c.scope, sessionId: 'other-session' };
  const monitor = attachTicketMonitor({ store: c.store, actor: { id: 'actor-1', site: 'site-1' }, scope, session, authority: c.authority, publisher: c.publisher });
  t.after(() => monitor.dispose());
  c.emitSample();
  assert.equal(c.read().sample, null);
  assert.equal(c.hasEntry(), false);
});

test('matching viewer sees null for an unbound session', (t) => {
  const c = setup(t);
  const session = { ...c.session, id: undefined };
  const scope = { ...c.scope, sessionId: undefined };
  const monitor = attachTicketMonitor({ store: c.store, actor: { id: 'actor-1', site: 'site-1' }, scope, session, authority: c.authority, publisher: c.publisher });
  t.after(() => monitor.dispose());
  c.emitSample();
  assert.equal(c.read().sample, null);
  assert.equal(c.hasEntry(), false);
});

test('fails closed when trusted session proof is missing, throwing, or mismatched', (t) => {
  const c = setup(t);
  const monitor = attachTicketMonitor({
    store: c.store,
    actor: { id: 'actor-1', site: 'site-1' },
    scope: c.scope,
    session: c.session,
    authority: c.authority,
    publisher: c.publisher,
  });
  t.after(() => monitor.dispose());
  c.emitSample();
  assert.ok(c.hasEntry(), 'monitor published the real sample entry');
  assert.ok(c.read().sample);

  const original = c.store.confirmedSession;
  delete c.store.confirmedSession;
  assert.deepEqual(c.read(), { sample: null });
  assert.ok(c.hasEntry(), 'failed reads do not remove the monitor entry');

  c.store.confirmedSession = () => {
    throw new Error('session proof unavailable');
  };
  assert.deepEqual(c.read(), { sample: null });

  c.store.confirmedSession = () => null;
  assert.deepEqual(c.read(), { sample: null });

  c.store.confirmedSession = () => 12;
  assert.deepEqual(c.read(), { sample: null });

  c.store.confirmedSession = () => 'other-session';
  assert.deepEqual(c.read(), { sample: null });

  c.store.confirmedSession = original;
  assert.equal(c.read().sample.sessionId, publicSessionId());
});
