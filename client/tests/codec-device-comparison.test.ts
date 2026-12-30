import assert from "node:assert/strict";
import { test } from "node:test";
import { compareDevices } from "./fixtures/codec-device-comparison.ts";

const mac = [
  "rete-codec-probe-v3",
  "hardware-required h264 ok property true 3",
  "hardware-required h265 ok property true 3",
  "hardware-disabled h264 unknown selected-id 3",
  "hardware-disabled h265 unavailable create",
  "",
].join("\n");
const linux = [
  "rete-codec-linux-vm-v1",
  "linux-vm apple colima-attested guest-devices-only",
  "h264 software libx264 h264 320x240 3",
  "h265 software libx265 hevc 320x240 3",
  "",
].join("\n");

test("compares observed paths and production client choices independently", () => {
  const { macOS, linuxVM } = compareDevices(mac + linux);
  assert.equal(macOS.path, "hardware");
  assert.equal(linuxVM.path, "software");
  assert.equal(linuxVM.provenance.container, null);
  assert.equal(linuxVM.provenance.colima, "operator-attested");
  assert.equal(linuxVM.provenance.virtualization, "apple");
  assert.deepEqual(macOS.observations.map(row => row.codec), ["h264", "h265"]);
  assert.deepEqual(linuxVM.observations.map(row => [row.codec, row.path]), [
    ["h264", "software"], ["h265", "software"],
  ]);
  for (const device of [macOS, linuxVM]) {
    assert.equal(device.preferred, "h265");
    assert.deepEqual(device.profiles.map(({ profile }) => [
      profile.selected, profile.requested, profile.encoder, profile.requestReason,
    ]), [
      ["h264", "h264", "h264", "selectedRequested"],
      ["h265", "h265", "h265", "selectedRequested"],
      ["h265", "h264", "h264", "decoderMissing"],
      ["av1", "h265", "h265", "hostMissing"],
    ]);
  }
});

const docker = linux.replace("guest-devices-only", "docker isolated-devices-nonroot-no-network");

test("preserves independent Apple VM and Docker provenance", () => {
  const { linuxVM } = compareDevices(mac + docker);
  assert.deepEqual(linuxVM.provenance, {
    virtualization: "apple",
    container: "docker",
    colima: "operator-attested",
    devices: "isolated-namespace-checked",
    nonrootAndLoopbackOnlyChecked: true,
  });
  assert.equal(linuxVM.path, "software");
  assert.equal(linuxVM.observations.length, 2);
});

test("rejects missing, repeated, oversized and contradictory evidence", () => {
  for (const input of [
    mac,
    linux,
    mac + linux + linux,
    mac + linux + " ".repeat(1024),
    mac + linux.replace("h264 software libx264 h264 320x240 3\n", ""),
    mac + linux.replace("guest-devices-only", "gpu-passthrough"),
    mac + docker.replace("linux-vm apple", "linux-vm kvm"),
    mac + docker.replace("isolated-devices-nonroot-no-network", "guest-devices-only"),
    mac + docker.replace("linux-vm apple", "linux-vm docker"),
    mac + linux.replace("libx264 h264", "libx265 hevc"),
    mac + linux.replace("320x240 3", "320x240 2"),
    mac + linux.replace("320x240 3", "640x480 3"),
    mac.replace("property true", "property false") + linux,
    mac.replace("ok property true 3", "unknown selected-id 3") + linux,
  ]) {
    assert.throws(() => compareDevices(input), /Invalid .* (envelope|aggregate|observation)/);
  }
});

test("unavailable required observations cannot become unsupported or successful", () => {
  assert.throws(() => compareDevices(mac.replace("ok property true 3", "unavailable prepare") + linux),
    { message: "macOS hardware unavailable: h264 (prepare)" });
  assert.throws(() => compareDevices(mac + linux.replace("software libx265 hevc 320x240 3", "unavailable decode")),
    { message: "Linux VM unavailable: h265 (decode)" });
});
