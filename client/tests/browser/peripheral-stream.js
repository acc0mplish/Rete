import { PeripheralConsent } from "../../src/lib/peripheral-consent.ts";
import { PeripheralOccupancy } from "../../src/lib/peripheral-occupancy.ts";
import { openPeripheralStream, PERIPHERAL_PENDING_LIMIT } from "../../src/lib/peripheral-stream.ts";

const status = document.querySelector("#result");
const violations = [];
document.addEventListener("securitypolicyviolation", (event) => violations.push(event.violatedDirective));

function equal(actual, expected, description) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(description);
}

async function verify() {
  let now = 0;
  const occupancy = new PeripheralOccupancy(() => now);
  const consent = new PeripheralConsent(occupancy);
  const camera = { id: "cam", kind: "camera", synthetic: true, driver: "ready", policy: "allow" };
  const mic = { ...camera, id: "mic", kind: "microphone" };
  for (const device of [camera, mic, { ...mic, id: "missing", driver: "missing" }]) {
    equal(consent.register(device), true, "register synthetic device");
  }
  const open = (id, owner = "session", expiresAt) => openPeripheralStream(consent, id, owner, { expiresAt });
  function channel(id, owner, expiresAt) {
    const result = open(id, owner, expiresAt);
    if (!result.allowed) throw new Error(result.reason);
    return result.channel;
  }

  equal(open("cam"), { allowed: false, reason: "consent-required" }, "camera blocked before approval");
  equal(open("mic"), { allowed: false, reason: "consent-required" }, "mic blocked before approval");
  for (const id of ["cam", "mic", "missing"]) equal(consent.approve(id), true, "approve device");
  equal(open("missing"), { allowed: false, reason: "driver-missing" }, "missing driver blocks bytes");
  const video = channel("cam");
  const audio = channel("mic", "session", 10);
  equal(open("cam", "other"), { allowed: false, reason: "in-use" }, "another owner cannot attach");

  for (let i = 0; i < PERIPHERAL_PENDING_LIMIT; i++) equal(video.produce(), "queued", "queue canvas frame");
  equal(video.produce(), "full", "pending frame limit");
  const frame = video.read();
  equal([frame.format, frame.width, frame.height], ["rgba8", 2, 2], "canvas frame format");
  equal([...frame.bytes], [255, 0, 0, 255, 255, 0, 0, 255, 0, 0, 255, 255, 0, 0, 255, 255], "canvas pixels");

  equal(audio.produce(), "queued", "queue PCM");
  const sound = audio.read();
  equal([sound.format, sound.sampleRate, sound.bytes.length], ["pcm-s16le", 8000, 320], "PCM format");
  const pcm = new DataView(sound.bytes.buffer);
  equal([pcm.getInt16(0, true), pcm.getInt16(20, true)], [4096, -4096], "PCM waveform");

  equal(consent.revoke("cam"), true, "revoke camera with frames pending");
  equal(video.read(), undefined, "same-turn revoked video read");
  equal(video.produce(), "detached", "revoked video cannot produce");
  equal(video.audit(), {
    queued: PERIPHERAL_PENDING_LIMIT, delivered: 1, discarded: PERIPHERAL_PENDING_LIMIT - 1, detached: true,
  }, "video audit contains counters and state only");

  equal(audio.produce(), "queued", "queue audio before expiry");
  now = 10;
  equal(audio.read(), undefined, "expired audio read");
  equal(audio.audit(), { queued: 2, delivered: 1, discarded: 1, detached: true }, "audio audit contains no content");

  equal(consent.approve("cam"), true, "reapprove camera");
  const beforeReplace = channel("cam");
  equal(beforeReplace.produce(), "queued", "queue before replacement");
  const replacement = consent.replace(occupancy.holder("cam"));
  equal(replacement.allowed, true, "replace camera lease");
  equal(beforeReplace.read(), undefined, "old channel cannot read after replacement");
  beforeReplace.stop();
  equal(occupancy.holder("cam")?.token === replacement.lease.token, true, "stale stop preserves replacement");
  equal(consent.releaseOwner("session"), 1, "end old session");

  const fresh = channel("cam", "other");
  equal(fresh.read(), undefined, "new channel starts empty");
  equal(fresh.produce(), "queued", "queue before session end");
  equal(consent.releaseOwner("other"), 1, "release new session");
  await Promise.resolve();
  equal(fresh.audit(), { queued: 1, delivered: 0, discarded: 1, detached: true }, "abandoned queue cleared");
  equal(fresh.read(), undefined, "session end blocks read");

  const stopped = channel("mic", "other");
  equal(stopped.produce(), "queued", "queue before stop");
  stopped.stop();
  equal(stopped.read(), undefined, "stop discards queued audio");
  equal(occupancy.holder("mic"), undefined, "stop releases occupancy");
  equal([localStorage.length, sessionStorage.length], [0, 0], "no storage");
  equal(violations, [], "no CSP violations");
}

verify().then(() => {
  status.dataset.state = "pass";
}).catch((error) => {
  status.dataset.state = "fail";
  status.textContent = error.message;
  throw error;
});
