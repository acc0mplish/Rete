import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import vm from "node:vm";
import { ConnectionAttempt } from "../src/lib/connection-attempt.ts";
import { closeHidden, disconnectParked, hiddenClosePhase } from "../src/lib/hidden-close.ts";
import { createRemotePowerProvider } from "../src/lib/remote-power-provider.ts";
import { composeSessionServices } from "../src/lib/session-services.ts";
import { createSessionFileDropBinding } from "../src/lib/session-file-drop-provider.ts";
import { createSessionWatermarkProvider } from "../src/lib/session-watermark-provider.ts";
import { createHostCaptureServices } from "../src/lib/session-capture-approval.ts";
import { viewerFitSessionSource } from "./viewer-fit-session.ts";

function source(name: string) {
  const text = readFileSync(new URL("../src/lib/" + name + ".ts", import.meta.url), "utf8");
  return stripTypeScriptTypes(text.replace(/^import[\s\S]*?from "[^"]+";\r?\n/gm, ""))
    .replace(/\bexport\s+/g, "").replace(/import\.meta\.env\.DEV/g, "false").replace(/import\.meta\.env\.RETE_REGION_CAPTURE_INCLUDED/g, "false")
    .replace(/import\.meta\.env\.VITE_RETE_SCREEN_OCR/g, "false").replace(/import\.meta\.env\.VITE_RETE_LOCAL_PRINT/g, "false");
}

const noop = () => {};
const consoleSource = source("console") + "\nConsoleLink";
const sessions = [
  ["terminal", source("terminal") + "\nTerminalSession.prototype"],
  ["desktop", viewerFitSessionSource() + "\nRemoteSession.prototype"],
];

function fixture(script: string) {
  let deliver!: (data: unknown) => void;
  let next = 0, released = 0, removed = 0;
  const posted: any[] = [];
  const timers = new Map<number, () => void>();
  const clock = {
    setTimeout(fn: () => void) { timers.set(++next, fn); return next; },
    clearTimeout(id: number) { timers.delete(id); },
  };
  const ConsoleLink = vm.runInNewContext(consoleSource, {
    ...clock, setInterval: noop, clearInterval: noop, performance, rivBackend: Promise.resolve(null),
    createRemotePowerProvider, composeSessionServices, createSessionFileDropBinding,
    createSessionWatermarkProvider, createHostCaptureServices,
    ConsoleWorker: class {
      onmessage!: (event: unknown) => void;
      constructor() { deliver = data => this.onmessage({ data }); }
      postMessage(data: unknown) { posted.push(data); }
    },
  });
  const link = new ConsoleLink(async () => "ws://test.invalid");
  deliver({ t: "open" });
  const prototype = vm.runInNewContext(script, {
    ...clock, window: clock, performance, store: { get: () => ({}) }, disconnectParked,
    toProblem: (error: unknown) => error,
  });
  const release = () => { released++; };
  const s = Object.assign(Object.create(prototype), {
    code: "123456", mode: "desktop", state: "connecting", sid: null, connectedOnce: false,
    link, attempt: new ConnectionAttempt(), retries: 0, token: null, resume: null,
    input: { reset: noop, dispose: noop }, view: { id: 1, dispose: release }, term: { dispose: release },
    audio: { disable: noop }, settings: { codec: "h264" }, cursorSlots: new Map(),
    popouts: new Map(), opening: new Map(), effectiveSettings: () => ({}), wantedView: () => [],
    emit: noop, detach: noop, clearQualityConnection: noop, invalidateMonitorConnection: noop,
    stopNative: noop, stopUsbVideo: noop, resetVirtualDisplays: noop, invalidateFrameRates: noop,
    syncAudio: noop, syncMic: noop, syncGamepads: noop, applyCursor: noop, placeCanvases: noop,
  });
  const send = (data: unknown) => deliver({ t: "text", text: JSON.stringify(data) });
  const sent = () => posted.filter(m => m.t === "send").map(m => JSON.parse(m.text));
  const reply = (data: object, id = sent().at(-1).id) => send({ type: "reply", id, ...data });
  return {
    s, link, posted, sent, reply, timers, send, deliver,
    close: () => closeHidden(s, () => !removed, noop, () => { removed++; }),
    check(phase?: string) {
      assert.equal(hiddenClosePhase(s), phase);
      assert.deepEqual([removed, released], phase ? [0, 0] : [1, 1]);
      if (!phase) {
        assert.equal(s.sid, null);
        assert.equal(s.state, "closed");
        assert.equal(timers.size, 0);
      }
    },
  };
}

for (const [kind, script] of sessions) {
  test(kind + " parked during connect waits for the matching local teardown reply without Closed", async () => {
    const f = fixture(script);
    const opening = f.s.open();
    f.close();
    f.check("sending");
    assert.deepEqual(f.sent().map(m => m.cmd), ["connect"]);
    f.reply({ ok: { sid: 17 } });
    await opening;
    await flush();
    const request = f.sent().at(-1);
    assert.equal(typeof request.id, "number");
    assert.deepEqual(request, { id: request.id, cmd: "disconnect", sid: 17 });
    f.reply({ ok: "localTransportClosed" }, request.id + 1);
    f.close();
    await flush();
    f.check("sending");
    assert.equal(f.posted.some(m => m.t === "unbind"), false);
    f.reply({ ok: "localTransportClosed" });
    await flush();
    f.check();
    assert.equal(f.posted.filter(m => m.t === "unbind").length, 1);
    assert.equal(f.sent().length, 2);
  });

  test(kind + " early Closed still requires local cleanup of the late connect SID", async () => {
    const f = fixture(script);
    const opening = f.s.open();
    const { ch } = f.sent()[0];
    f.close();
    f.send({ type: "event", ch, event: { type: "closed", reason: { kind: "serverLost" }, retry: false } });
    f.reply({ ok: { sid: 31 } });
    await opening;
    await flush();
    f.check("sending");
    assert.equal(f.sent().at(-1).sid, 31);
    f.reply({ err: { kind: "failed" } });
    await flush();
    f.check("retry");
    if (kind === "terminal") {
      f.deliver({ t: "closed" });
      for (const [id, fire] of f.timers) { f.timers.delete(id); fire(); }
      f.deliver({ t: "open" });
      f.close();
      await flush();
      f.check();
      assert.equal(f.sent().length, 2, "must not reuse the old SID on a replacement socket");
      return;
    }
    f.close();
    assert.equal(f.sent().at(-1).sid, 31);
    f.reply({ ok: "localTransportClosed" });
    await flush();
    f.check();
  });

  test(kind + " prior establishment prevents abandonment based on hostOffline alone", async () => {
    const f = fixture(script);
    Object.assign(f.s, { state: "waiting", closedReason: { kind: "hostOffline" }, connectedOnce: true });
    f.close();
    await flush();
    f.check("retry");
    assert.equal(f.sent().length, 0);
  });
  for (const [reason, state] of [["hostOffline", "waiting"], ["notConnected", "reconnecting"]]) {
    test(kind + " initial " + reason + " can be abandoned without a disconnect", async () => {
      const f = fixture(script);
      const opening = f.s.open();
      f.reply({ err: { kind: reason } });
      await opening;
      assert.equal(f.s.state, state);
      assert.equal(f.s.pendingConnect, undefined);
      assert.equal(f.timers.size, 1);
      f.close();
      f.s.serverConnected();
      await flush();
      f.check();
      assert.equal(f.sent().length, 1);
    });
  }
  for (const during of [false, true]) {
    test(kind + " transient first retry failure, close during reply = " + during, async () => {
      const f = fixture(script);
      const opening = f.s.open();
      f.reply({ err: { kind: "hostOffline" } });
      await opening;
      f.s.serverConnected();
      const retry = f.sent().at(-1);
      assert.equal(f.sent().length, 2);
      if (during) {
        f.close();
        f.reply({ err: { kind: "failed" } }, f.sent()[0].id);
        await flush();
        f.check("sending");
      }
      f.reply({ err: { kind: "failed" } }, retry.id);
      await flush();
      if (!during) {
        assert.equal(f.s.state, "reconnecting");
        assert.equal(f.timers.size, 1);
        f.close();
      }
      f.s.reconnect();
      f.s.serverConnected();
      await flush();
      f.check();
      assert.equal(f.sent().length, 2);
    });
  }

  for (const success of [false, true]) {
    test(kind + " stale first reply drains only a returned SID, success = " + success, async () => {
      const f = fixture(script);
      const opening = f.s.open();
      f.s.attempt.invalidate();
      f.close();
      f.check("sending");
      f.reply(success ? { ok: { sid: 41 } } : { err: { kind: "failed" } });
      await opening;
      await flush();
      if (success) {
        f.check("sending");
        assert.equal(f.sent().at(-1).sid, 41);
        f.reply({ ok: "localTransportClosed" });
        await flush();
      }
      f.check();
      assert.equal(f.sent().length, success ? 2 : 1);
    });
  }

  test(kind + " offline wait cannot bypass a fresh pending connect", async () => {
    const f = fixture(script);
    const opening = f.s.open();
    f.reply({ err: { kind: "hostOffline" } });
    await opening;
    f.s.serverConnected();
    f.close();
    await flush();
    f.check("sending");
    f.reply({ ok: { sid: 23 } });
    await flush();
    assert.equal(f.sent().at(-1).sid, 23);
    f.reply({ ok: "localTransportClosed" });
    await flush();
    f.check();
  });

  test(kind + " timeout, stale, legacy and error replies preserve the live SID for retry", async () => {
    const f = fixture(script);
    const connected = f.link.connect("123456", {}, null, noop, false);
    f.reply({ ok: { sid: 9 } });
    await connected;
    Object.assign(f.s, { state: "live", sid: 9, connectedOnce: true });
    f.close();
    const stale = f.sent().at(-1).id;
    assert.equal(f.timers.size, 1);
    for (const [id, fire] of f.timers) { f.timers.delete(id); fire(); }
    await flush();
    f.check("retry");
    assert.equal(f.posted.some(m => m.t === "close"), false);
    for (const invalid of [{ ok: null }, {}, { err: { kind: "failed" } }]) {
      f.close();
      f.reply({ ok: "localTransportClosed" }, stale);
      f.reply(invalid);
      await flush();
      f.check("retry");
      assert.equal(f.s.sid, 9);
      assert.equal(f.posted.some(m => m.t === "unbind"), false);
    }
    f.close();
    f.reply({ ok: "localTransportClosed" });
    await flush();
    f.check();
  });
}
