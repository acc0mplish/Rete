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
