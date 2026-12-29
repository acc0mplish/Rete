import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import type { Codec } from "../src/lib/api.ts";
import {
  DEFAULT_PRESET,
  PRESETS,
  SESSION_PRESETS,
  matchPreset,
  matchSessionPreset,
  presetSettings,
  sessionPresetSettings,
} from "../src/lib/presets.ts";
import { viewerFitSessionSource } from "./viewer-fit-session.ts";

test("document is session-only and existing connection presets are reused", () => {
  assert.deepEqual(PRESETS.map(({ id }) => id), ["saver", "balanced", "smooth", "hd", "native"]);
  assert.equal(DEFAULT_PRESET, "balanced");
  assert.equal(SESSION_PRESETS.length, PRESETS.length + 1);
  for (const preset of PRESETS) {
    assert.equal(SESSION_PRESETS.find(({ id }) => id === preset.id), preset);
  }

  const savedQuality = { fps: 24, bitrateKbps: 1200, maxShort: 720, adaptive: false, codec: "h265" } as const;
  assert.equal(matchPreset(savedQuality), "saver");
  assert.equal(matchSessionPreset(savedQuality), null);
  assert.equal(matchPreset(sessionPresetSettings("document", "h265")), null);
});

test("session restore returns the original manual values after switching presets", () => {
  const manual = { fps: 60, bitrateKbps: 5200, maxShort: 1080, adaptive: false, codec: "h264" } as const;
  const sent: unknown[] = [];
  const saved: unknown[] = [];
  const s = runInNewContext(viewerFitSessionSource() + "\nObject.create(RemoteSession.prototype)");
  Object.assign(s, {
    state: "live",
    sid: 1,
    qualityHello: true,
    qualityConnectionId: 1,
    settings: manual,
    pushSettings() { sent.push({ ...s.settings }); },
    emit() {},
    onSettingsChange() { saved.push({ ...s.settings }); },
  });

  const choices = (["document", "balanced", "saver"] as const)
    .map((id) => sessionPresetSettings(id, manual.codec));
  for (const choice of choices) s.applyQualityPreset(choice);
  assert.deepEqual({ ...s.qualityBeforePreset }, manual);
  s.restoreQualityPreset();
  s.restoreQualityPreset();
  assert.deepEqual({ ...s.settings }, manual);
  assert.equal(s.qualityBeforePreset, null);
  assert.deepEqual(sent, [...choices, manual]);
  assert.deepEqual(saved, sent);
});

test("session presets keep the supplied codec and match persistent quality fields", () => {
  const codecs: Codec[] = ["h264", "h265", "av1", "av1High", "riv"];
  for (const codec of codecs) {
    const document = sessionPresetSettings("document", codec);
    assert.deepEqual(document, { fps: 24, bitrateKbps: 6000, maxShort: 1440, adaptive: true, codec });
    for (const { id } of PRESETS) {
      assert.deepEqual(sessionPresetSettings(id, codec), presetSettings(id, codec));
    }
    for (const { id } of SESSION_PRESETS) {
      const quality = sessionPresetSettings(id, codec);
      assert.equal(matchSessionPreset({ ...quality, drawCursor: true, videoPaused: true }), id);
      assert.equal(matchSessionPreset({ ...quality, adaptive: false }), null);
      assert.equal(matchSessionPreset({ ...quality, fps: quality.fps + 1 }), null);
      assert.equal(matchSessionPreset({ ...quality, bitrateKbps: quality.bitrateKbps + 1 }), null);
      assert.equal(matchSessionPreset({ ...quality, maxShort: quality.maxShort + 1 }), null);
    }

    document.fps = 30;
    assert.equal(sessionPresetSettings("document", codec).fps, 24);
  }
});
