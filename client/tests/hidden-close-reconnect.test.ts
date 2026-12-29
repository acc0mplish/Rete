import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import vm from "node:vm";
import { ConnectionAttempt } from "../src/lib/connection-attempt.ts";
import { closeHidden, disconnectParked, hiddenClosePhase } from "../src/lib/hidden-close.ts";
import { captureSessionVisibility, restoreDecision } from "../src/lib/session-visibility.ts";
import { viewerFitSessionSource } from "./viewer-fit-session.ts";

const terminal = stripTypeScriptTypes(readFileSync(new URL("../src/lib/terminal.ts", import.meta.url), "utf8")
  .replace(/^import[\s\S]*?from "[^"]+";\r?\n/gm, "").replace(/\bexport\s+/g, ""));
const noop = () => {};
const closed = (retry: boolean, kind = "serverLost") => ({ type: "closed", reason: { kind }, retry });

for (const [kind, source] of [
  ["desktop", viewerFitSessionSource() + "\nRemoteSession.prototype"],
  ["terminal", terminal + "\nTerminalSession.prototype"],
]) {
  function fixture() {
    const timers = new Set<number>();
    let next = 0, releases = 0, removed = false, fail = false;
    const prototype = vm.runInNewContext(source, {
      disconnectParked, performance, store: { get: () => ({}) },
      window: { setTimeout() { timers.add(++next); return next; } },
      clearTimeout(id: number) { timers.delete(id); },
    });
    const reply = Promise.withResolvers<{ sid: number }>();
    const commands: number[] = [];
    let deliver!: (event: ReturnType<typeof closed>) => void;
    const release = () => { releases++; };
    const s = Object.assign(Object.create(prototype), {
      kind, mode: "desktop", state: "live", sid: 7, attempt: new ConnectionAttempt(), retries: 0,
      link: {
        connect(_code: string, _options: unknown, _view: unknown, sink: typeof deliver) {
          deliver = sink;
          return reply.promise;
        },
        async command(command: { cmd: string; sid: number }) {
          assert.equal(command.cmd, "disconnect");
          commands.push(command.sid);
          if (fail) throw Error("disconnect failed");
        },
      },
      input: { reset: noop, dispose: noop }, view: { dispose: release }, term: { dispose: release },
      audio: { disable: noop }, settings: { codec: "h264" }, cursorSlots: new Map(),
      popouts: new Map(), opening: new Map(), effectiveSettings: () => ({}), wantedView: () => [],
      emit: noop, detach: noop, clearQualityConnection: noop, invalidateMonitorConnection: noop,
      stopNative: noop, stopUsbVideo: noop, resetVirtualDisplays: noop, invalidateFrameRates: noop,
      syncAudio: noop, syncMic: noop, syncGamepads: noop, applyCursor: noop, placeCanvases: noop,
      onConnected: () => assert.fail("parked connection became active"),
    });
    return {
      s, timers, reply, commands, failSend(value: boolean) { fail = value; },
      event: (retry: boolean) => deliver(closed(retry)),
      close: () => closeHidden(s, () => !removed, noop, () => { removed = true; }),
      check(phase?: string) {
        assert.equal(hiddenClosePhase(s), phase);
        assert.equal(removed, phase === undefined);
        assert.equal(releases, removed ? 1 : 0);
        assert.equal(timers.size, 0);
      },
    };
  }

  for (const [reason, state] of [["serverLost", "reconnecting"], ["hostOffline", "waiting"]]) {
    test(kind + " cancels acknowledged " + state + " and releases once", async () => {
      const f = fixture();
      f.s.onEvent(closed(true, reason));
      assert.equal(f.s.state, state);
      assert.equal(f.s.sid, null);
      assert.equal(f.timers.size, 1);
      f.close();
      f.s.serverConnected();
      await flush();
      f.close();
      f.check();
      assert.deepEqual(f.commands, []);
    });
  }

  test(kind + " recycled SID cannot restore across transport epochs", () => {
    const { s } = fixture();
    Object.assign(s, { id: "tab", server: "server", code: "123456", hostKey: "same", displays: [{ index: 0, name: "main" }],
      currentDisplay: 0, shown: [0], allDisplays: false, scaleMode: "native", zoom: 1 });
    s.link.transportEpoch = 1;
    const state = { sessions: [s], parkedTabs: [s] }, snapshot = captureSessionVisibility(s);
    assert.ok(restoreDecision(s, state, { snapshot }).allowed);
    s.link.transportEpoch++;
    const result = restoreDecision(s, state, { snapshot });
    assert.ok(!result.allowed && result.reason === "generation");
  });

  for (const connectedOnce of [false, true]) {
    test(kind + " notConnected close with prior connection " + connectedOnce, async () => {
      const f = fixture();
      Object.assign(f.s, { sid: null, connectedOnce, acknowledgedClose: false });
      f.s.scheduleRetry({ kind: "notConnected" });
      assert.equal(f.s.state, "reconnecting");
      assert.equal(f.timers.size, 1);
      f.close();
      f.s.serverConnected();
      await flush();
      f.check(connectedOnce ? "retry" : undefined);
      assert.deepEqual(f.commands, []);
    });
  }

  test(kind + " null SID without closure cannot authorize removal", async () => {
    const f = fixture();
    Object.assign(f.s, { sid: null, state: "waiting" });
    f.close();
    await flush();
    f.check("retry");
    f.close();
    f.check("retry");
  });

  test(kind + " retry event during disconnect needs explicit close and cannot restart", async () => {
    const f = fixture();
    f.close();
    await flush();
    f.s.onEvent(closed(true));
    f.check("waiting");
    f.s.reconnect();
    f.close();
    await flush();
    f.check();
    assert.deepEqual(f.commands, [7]);
  });

  test(kind + " failed initial open has no previous close evidence", async () => {
    const f = fixture();
    Object.assign(f.s, { sid: null, state: "connecting" });
    const opening = f.s.start();
    f.close();
    f.reply.reject(Error("offline"));
    await assert.rejects(opening, /offline/);
    await flush();
    f.check("retry");
    assert.deepEqual(f.commands, []);
  });

  for (const reconnect of [false, true]) {
    test(kind + " preempts " + (reconnect ? "reconnect" : "open") + " and retries failed disconnect", async () => {
      const f = fixture();
      if (reconnect) f.s.onEvent(closed(true));
      else Object.assign(f.s, { sid: null, state: "connecting" });
      const opening = f.s.start();
      f.close();
      f.close();
      f.check("sending");
      f.failSend(true);
      f.reply.resolve({ sid: 21 });
      await opening;
      await flush();
      f.check("retry");
      assert.equal(f.s.sid, 21);
      f.failSend(false);
      f.close();
      await flush();
      f.check("waiting");
      assert.deepEqual(f.commands, [21, 21]);
      f.event(false);
      f.check();
    });
  }

  test(kind + " closed before connect reply still drains late SID", async () => {
    const f = fixture();
    Object.assign(f.s, { sid: null, state: "connecting" });
    const opening = f.s.start();
    f.close();
    f.event(false);
    f.check("sending");
    f.failSend(true);
    f.reply.resolve({ sid: 31 });
    await opening;
    await flush();
    f.check("retry");
    f.failSend(false);
    f.close();
    await flush();
    assert.deepEqual(f.commands, [31, 31]);
    f.check();
  });

  test(kind + " rejected reconnect retains previous close evidence", async () => {
    const f = fixture();
    f.s.onEvent(closed(true));
    const opening = f.s.start();
    f.close();
    f.reply.reject(Error("offline"));
    await assert.rejects(opening, /offline/);
    await flush();
    f.check();
    assert.deepEqual(f.commands, []);
  });
}
