import assert from "node:assert/strict";
import { test } from "node:test";
import type { PrivacyState } from "../src/lib/api.ts";
import { reportsInputProtectionRequired } from "../src/lib/input-protection.ts";
import en from "../src/locales/en.ts";
import { koDisplay } from "../src/locales/koDisplay.ts";
import type { sessionHarness } from "./session.test.ts";

const marker = "input-protection-required";
const privacy = (state: PrivacyState, detail: string | null = marker) => ({ type: "privacy", state, detail });

test("input protection recognizes only the exact marker on a non-On state", () => {
  for (const state of ["off", "starting", "screenOnly", "failed", "unavailable", "notAllowed"] as const) {
    assert.equal(reportsInputProtectionRequired(state, marker), true);
    assert.equal(reportsInputProtectionRequired(state, null), false);
    assert.equal(reportsInputProtectionRequired(state, `prefix-${marker}`), false);
  }
  assert.equal(reportsInputProtectionRequired("on", marker), false);
  for (const copy of [en["privacy.inputProtectionRequired"], koDisplay["privacy.inputProtectionRequired"]]) {
    assert.ok(copy.length > 0);
    assert.equal(copy.includes(marker), false);
  }
});

export function registerInputProtectionSessionTests(harness: typeof sessionHarness, granted: object) {
  const approveMic = (h: { event: (ev: unknown) => void }) =>
    h.event({ type: "peripheral", module: "media.mic", approval: "approved", occupancy: "self", revoked: false });
  test("input protection warns without sending a mic command when mic state is uninitialized", async () => {
    const h = harness(async () => granted);
    const s = h.create("desktop");
    await s.start();
    Reflect.deleteProperty(s, "micEnabled");
    Reflect.deleteProperty(s, "micCapturing");
    Reflect.deleteProperty(s, "micOn");

    h.event(privacy("off"));
    assert.equal(s.inputProtectionWarning, true);
    assert.deepEqual(h.calls.filter(([cmd]) => cmd === "mic"), []);
    s.dispose();
  });

  test("mic failure marker alone stops forwarding across foreground resume while privacy stays on", async () => {
    const h = harness(async () => granted);
    const s = h.create("desktop");
    await s.start();
    s.setForeground(true);
    approveMic(h);
    const capture: string[] = [];
    s.mic = { async start() { capture.push("start"); }, stop() { capture.push("stop"); } };
    h.event(privacy("on", null));
    h.event({ type: "mic", state: "ready", detail: null });
    s.setMicEnabled(true);
    assert.equal(s.micLive, true);
    h.event({ type: "mic", state: "failed", detail: marker });
    assert.equal(s.privacyState, "on");
    assert.equal(s.inputProtectionWarning, false);
    assert.equal(s.micEnabled, false);
    assert.equal(s.micLive, false);
    s.setForeground(false);
    h.event({ type: "mic", state: "ready", detail: null });
    s.setForeground(true);
    assert.equal(s.micEnabled, false);
    assert.deepEqual(capture, ["start", "stop"]);
    assert.deepEqual(h.calls.filter(([cmd]) => cmd === "mic"), [["mic", 7, true], ["mic", 7, false]]);
    s.setMicEnabled(true);
    assert.deepEqual(capture, ["start", "stop", "start"]);
    s.dispose();
  });

  test("input protection stops microphone forwarding and requires a manual restart", async () => {
    const h = harness(async () => granted);
    const s = h.create("desktop");
    await s.start();
    s.setForeground(true);
    approveMic(h);
    let rejectOldStart = (_error: string) => {};
    const capture: string[] = [];
    s.mic = {
      start: () => {
        capture.push("start");
        return capture.length === 1
          ? new Promise<void>((_resolve, reject) => { rejectOldStart = reject; })
          : Promise.resolve();
      },
      stop: () => capture.push("stop"),
    };
    const commands = () => h.calls.filter(([cmd]) => cmd === "mic");
    h.event({ type: "mic", state: "ready", detail: null });
    s.setMicEnabled(true);
    assert.equal(s.micLive, true);

    h.event(privacy("screenOnly"));
    assert.equal(s.micEnabled, false);
    assert.equal(s.micLive, false);
    assert.deepEqual(capture, ["start", "stop"]);
    h.event({ type: "mic", state: "ready", detail: null });
    s.setMicEnabled(true);
    s.setMicEnabled(false);
    assert.deepEqual(commands(), [["mic", 7, true], ["mic", 7, false]]);

    h.event(privacy("on", null));
    assert.equal(s.micEnabled, false);
    assert.deepEqual(capture, ["start", "stop"]);
    assert.equal(commands().length, 2);
    s.setMicEnabled(true);
    rejectOldStart("denied");
    await Promise.resolve();
    assert.equal(s.micError, null);
    assert.equal(s.micLive, true);
    assert.deepEqual(capture, ["start", "stop", "start"]);
    assert.deepEqual(commands(), [["mic", 7, true], ["mic", 7, false], ["mic", 7, true]]);
    s.dispose();
  });

  test("input protection invalidates a pending microphone module start", async () => {
    const h = harness(async () => granted);
    const s = h.create("desktop");
    await s.start();
    s.setForeground(true);
    approveMic(h);
    s.mic = null;
    let finishLoading = (_entry: { MicCapture: new () => object }) => {};
    const pending = new Promise<{ MicCapture: new () => object }>((resolve) => { finishLoading = resolve; });
    const loadModuleEntry = h.sandbox.loadModuleEntry;
    h.sandbox.loadModuleEntry = (id: string) => id === "media.mic" ? pending : loadModuleEntry(id);
    let starts = 0;
    class MicCapture {
      async start() { starts++; }
      stop() {}
    }
    h.event({ type: "mic", state: "ready", detail: null });
    s.setMicEnabled(true);
    h.event(privacy("failed"));
    h.event(privacy("on", null));
    s.setMicEnabled(true);
    finishLoading({ MicCapture });
    await s.micEntryPromise();
    assert.equal(starts, 1);
    s.dispose();
  });

  test("desktop host privacy reports keep actual state and preserve stop and release", async () => {
    const h = harness(async () => granted);
    const s = h.create("desktop");
    await s.start();
    for (const state of ["off", "starting", "failed", "screenOnly"] as const) {
      h.event(privacy(state));
      assert.equal(s.privacyState, state);
      assert.equal(s.inputProtectionWarning, true);
      assert.equal(s.privacyDetail, null);
    }
    assert.deepEqual(h.calls.filter(([cmd]) => cmd === "privacy"), []);
    s.dismissNotice();
    s.setPrivacy(false);
    assert.equal(s.inputProtectionWarning, true);
    assert.deepEqual(h.calls.filter(([cmd]) => cmd === "privacy"), [["privacy", 7, false]]);
    h.event(privacy("off", null));
    assert.equal(s.inputProtectionWarning, false);
    h.event(privacy("starting"));
    h.event(privacy("on", null));
    assert.equal(s.privacyState, "on");
    assert.equal(s.inputProtectionWarning, false);

    h.event(privacy("off"));
    let releases = 0;
    const reset = s.input.reset.bind(s.input);
    s.input.reset = () => { releases++; reset(); };
    h.event({ type: "viewOnly", on: true, locked: true });
    assert.equal(s.inputProtectionWarning, false);
    assert.ok(releases > 0);
    h.event(privacy("unavailable"));
    assert.equal(s.inputProtectionWarning, false);
    s.dispose();
  });

  test("desktop session reuse clears protection warning and ignores stale privacy reports", async () => {
    const requests: boolean[] = [];
    const h = harness(async (_code, _resume, opts) => {
      requests.push(opts.privacy);
      return granted;
    });
    const s = h.create("desktop");
    await s.start();
    const oldEvent = h.eventSink;
    h.event(privacy("off"));
    assert.equal(s.inputProtectionWarning, true);
    await s.start();
    oldEvent(privacy("failed"));
    assert.equal(s.inputProtectionWarning, false);
    assert.equal(s.privacyState, null);

    h.event(privacy("unavailable"));
    assert.equal(s.privacyState, "unavailable");
    assert.equal(s.inputProtectionWarning, true);
    assert.equal(s.privacyWanted, false);
    oldEvent(privacy("on", null));
    assert.equal(s.inputProtectionWarning, true);
    await s.start();
    h.event(privacy("unavailable", null));
    assert.equal(s.privacyState, "unavailable");
    assert.equal(s.inputProtectionWarning, false);
    await s.start();
    h.event(privacy("off", null));
    assert.equal(s.privacyState, "off");
    assert.equal(s.inputProtectionWarning, false);
    h.event(privacy("on", null));
    assert.equal(s.privacyState, "on");
    assert.equal(s.inputProtectionWarning, false);
    assert.deepEqual(requests, [false, false, false, false]);
    assert.deepEqual(h.calls.filter(([cmd]) => cmd === "privacy"), []);
    s.dispose();
  });
}
