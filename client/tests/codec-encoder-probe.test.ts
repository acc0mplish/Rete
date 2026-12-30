import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compareEncoderProbe, compareSoftwareEncoders, parseEncoderProbe } from "./fixtures/codec-encoder.ts";

const synthetic = [
  "rete-codec-probe-v3",
  "hardware-required h264 ok property true 3",
  "hardware-required h265 ok property true 3",
  "hardware-disabled h264 ok property false 3",
  "hardware-disabled h265 ok property false 3",
  "",
].join("\n");

function assertClientComparison(stdout: string) {
  const comparison = compareEncoderProbe(stdout);
  assert.deepEqual(comparison.map(row => row.mode), ["hardware-required", "hardware-disabled"]);
  for (const { profiles } of comparison) {
    assertProfiles(profiles);
  }
}

function assertProfiles(profiles: ReturnType<typeof compareEncoderProbe>[number]["profiles"]) {
  assert.deepEqual(profiles.map(({ usable, profile }) => [
    usable, profile.selected, profile.requested, profile.encoder,
    profile.requestReason, profile.encoderReason,
  ]), [
    [true, "h264", "h264", "h264", "selectedRequested", "encoderMatches"],
    [true, "h265", "h265", "h265", "selectedRequested", "encoderMatches"],
    [false, "h265", "h264", "h264", "decoderMissing", "encoderMatches"],
    [false, "av1", "h265", "h265", "hostMissing", "encoderMatches"],
  ]);
  assert.deepEqual(profiles.map(({ profile }) =>
    profile.support.find(row => row.codec === profile.selected)), [
    { codec: "h264", controller: true, host: true },
    { codec: "h265", controller: true, host: true },
    { codec: "h265", controller: false, host: true },
    { codec: "av1", controller: true, host: false },
  ]);
}

test("compare synthetic encoder observations with client selectors and diagnostics", () => {
  assertClientComparison(synthetic);
});

const alternate = synthetic.replaceAll("ok property false", "unknown selected-id");

test("disabled sessions with different IDs and absent flags retain unknown acceleration", () => {
  assert.deepEqual(parseEncoderProbe(alternate).slice(2), [
    { mode: "hardware-disabled", codec: "h264", status: "unknown", evidence: "selected-id", frames: 3 },
    { mode: "hardware-disabled", codec: "h265", status: "unknown", evidence: "selected-id", frames: 3 },
  ]);
  assert.throws(() => compareEncoderProbe(alternate), /h264 .*acceleration unknown.*h265 .*acceleration unknown/);
  assert.throws(() => compareEncoderProbe(synthetic.replace("ok property false", "unknown selected-id")),
    /acceleration unknown/);
  assertClientComparison(synthetic.replaceAll("ok property false", "ok list-property false"));
});

test("reject absent, malformed, duplicate, reordered or contradictory observations", () => {
  for (const malformed of [
    "",
    synthetic.replace("hardware-required h264 ok property true 3\n", ""),
    synthetic.replace("rete-codec-probe-v3", "rete-codec-probe-v1"),
    synthetic.replace("h264 ok property true", "h265 ok property true"),
    synthetic.replace("h264 ok property true 3\nhardware-required h265", "h265 ok property true 3\nhardware-required h264"),
    synthetic.replace("ok property true 3", "ok property false 3"),
    synthetic.replace("ok property false 3", "ok property true 3"),
    synthetic.replace("ok property true 3", "ok unknown 3"),
    synthetic.replace("ok property true 3", "ok 3"),
    synthetic.replace("ok property true 3", "ok property true 0"),
    synthetic.replace("ok property true 3", "ok property true 03"),
    synthetic.replace("ok property true 3", "ok property true 4"),
    synthetic.replace("ok property true 3", "ok property true 3 extra"),
    synthetic.replace("ok property true 3", "unavailable unknown"),
    synthetic.replace("ok property true 3", "ok selected-software-id 3"),
    synthetic.replace("ok property true 3", "ok explicit-software-id 3"),
    alternate.replace("unknown selected-id", "ok selected-software-id"),
    alternate.replace("unknown selected-id", "ok explicit-software-id"),
    alternate.replace("unknown selected-id", "ok selected-id"),
    alternate.replace("selected-id 3", "selected-id 0"),
    synthetic.replace("ok property true", "unknown selected-id"),
    synthetic.replace("ok property true", "ok list-property true"),
    synthetic.replace("ok property false", "ok list-property true"),
    synthetic.replaceAll("\n", "\r\n"),
    synthetic.slice(0, -1),
    synthetic + "\n",
  ]) {
    assert.throws(() => compareEncoderProbe(malformed), /Invalid encoder probe/);
  }
});

test("unavailable observations retain their stage and prevent a successful comparison", () => {
  for (const stage of ["create", "prepare", "pixels", "encode", "drain", "sample", "property", "mode", "encoderID", "encoderList"]) {
    const failed = synthetic.replace("h264 ok property true 3", `h264 unavailable ${stage}`);
    assert.deepEqual(parseEncoderProbe(failed)[0], {
      mode: "hardware-required", codec: "h264", status: "unavailable", stage,
    });
    assert.throws(() => compareEncoderProbe(failed), {
      message: `Encoder probe unavailable: hardware-required/h264 (${stage})`,
    });
  }
});

test("compare local VideoToolbox observations", {
  skip: process.env.RETE_CODEC_ENCODER_PROBE !== "1",
}, () => {
  assert.equal(process.platform, "darwin", "Encoder probe unavailable: requires macOS");
  const script = fileURLToPath(new URL("./fixtures/codec-selection-probe.swift", import.meta.url));
  const result = spawnSync("/usr/bin/swift", [script], {
    encoding: "utf8",
    maxBuffer: 64 * 1024,
    timeout: 120_000,
    killSignal: "SIGKILL",
  });
  assert.ok(!result.error && !result.signal && (result.status === 0 || result.status === 2),
    "Encoder probe unavailable: Swift execution failed");
  // Report only validated aggregate categories, never raw stdout or Swift diagnostics.
  assertClientComparison(result.stdout);
  assert.equal(result.status, 0, "Encoder probe reported a failed exit");
});

test("compare local libx264 and libx265 software encodes", {
  skip: process.env.RETE_CODEC_FFMPEG_PROBE !== "1",
}, t => {
  const profiles = compareSoftwareEncoders();
  if (profiles === null) return t.skip("ffmpeg executable unavailable");
  assertProfiles(profiles);
});
