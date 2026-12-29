import { createSyntheticCaptureCapability } from "../../src/lib/capture-access.ts";
import { observeOcrCapability } from "../../src/lib/ocr-policy.ts";
import { bindScreenOcr } from "../../src/lib/screen-ocr.ts";
import { approvedProfile, createEngineRecognizer } from "./screen-ocr-engine.js";

const koreanFont = 'bold 54px "Apple SD Gothic Neo"';
const samples = [
  { text: "대한민국 서울 한글 시험", font: koreanFont },
  { text: "OFFLINE OCR TEST 42", font: "bold 48px Arial, sans-serif" },
];
const probe = document.createElement("span");
probe.id = "korean-font-probe";
probe.lang = "ko";
probe.style.font = koreanFont;
probe.textContent = samples[0].text.replace(/\s/g, "");
document.body.append(probe);

const canvas = document.querySelector("canvas");
const region = { x: 16, y: 16, width: canvas.width, height: canvas.height };
canvas.width += 2 * region.x;
canvas.height += 2 * region.y;
const context = canvas.getContext("2d");
const scope = { sessionId: "fixture", surfaceId: "synthetic", grantId: "languages" };
const normalize = value => value.replace(/\s+/gu, "");

function drawSample({ text, font }) {
  context.fillStyle = "#000";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#fff";
  context.fillRect(region.x, region.y, region.width, region.height);
  context.fillStyle = "#000";
  context.font = font;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(text, region.x + region.width / 2, region.y + region.height / 2);
}

async function checkSample(sample) {
  drawSample(sample);
  const expected = normalize(sample.text);
  let state = {
    scope, canvas, active: true, captureConsent: "deny", captureModule: "allow",
    copyPolicy: "deny", copyModule: "allow", protection: "clear",
  };
  const listeners = new Set();
  const capability = createSyntheticCaptureCapability({
    scope, canvas, current: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  function change(update) {
    state = { ...state, ...update };
    for (const listener of listeners) listener();
  }

  let inspect = value => value;
  const recognizer = createEngineRecognizer(value => inspect(value));
  let preparations = 0;
  const clipboard = {
    async prepare() {
      preparations++;
      return () => { throw new Error("Unexpected clipboard commit"); };
    },
  };
  let view;
  let approved;
  const stop = observeOcrCapability(capability, approvedProfile, next => { approved = next; });
  const binding = bindScreenOcr({ scope, capability: approved, recognizer, clipboard }, next => { view = next; });

  async function interrupt(outcome, stop) {
    const arrived = Promise.withResolvers();
    const release = Promise.withResolvers();
    inspect = async value => {
      arrived.resolve(normalize(value) === expected);
      await release.promise;
      return value;
    };
    const job = binding.recognize(region);
    try {
      const valid = await Promise.race([arrived.promise, job.then(() => false)]);
      if (!valid || !view.pending || view.text !== "") return false;
      stop();
      if (view.pending || view.status !== outcome || view.text !== "") return false;
      release.resolve();
      return await job === outcome && !view.pending && view.status === outcome && view.text === "";
    } finally {
      release.resolve();
      await job;
      inspect = value => value;
    }
  }

  try {
    if (await binding.recognize(region) !== "optIn") return false;
    binding.setOptIn(true);
    if (await binding.recognize(region) !== "consent") return false;

    change({ captureConsent: "allow", captureModule: "deny" });
    if (await binding.recognize(region) !== "module") return false;
    change({ captureModule: "allow", protection: "watermark" });
    if (await binding.recognize(region) !== "watermark") return false;
    change({ protection: "clear" });
    if (await binding.recognize({ ...region, x: canvas.width }) !== "region") return false;

    if (await binding.recognize(region) !== "recognized" || normalize(view.text) !== expected) return false;
    if (await binding.copy() !== "clipboard" || preparations !== 0 || normalize(view.text) !== expected) {
      return false;
    }
    binding.cancel();
    if (view.text !== "" || view.status !== "cancelled") return false;

    if (await binding.recognize(region) !== "recognized" || normalize(view.text) !== expected) return false;
    change({ captureConsent: "deny" });
    if (view.text !== "" || view.status !== "consent") return false;
    change({ captureConsent: "allow" });

    if (!await interrupt("cancelled", () => binding.cancel())) return false;
    if (!await interrupt("consent", () => change({ captureConsent: "deny" }))) return false;
    if (await binding.recognize(region) !== "consent" || view.text !== "") return false;

    const expectedAudit = [
      ["recognize", "refused", "optIn"],
      ["recognize", "refused", "consent"],
      ["recognize", "refused", "module"],
      ["recognize", "refused", "watermark"],
      ["recognize", "refused", "region"],
      ["recognize", "allowed", "recognized"],
      ["copy", "refused", "clipboard"],
      ["recognize", "allowed", "recognized"],
      ["recognize", "refused", "cancelled"],
      ["recognize", "refused", "consent"],
      ["recognize", "refused", "consent"],
    ];
    const records = binding.audit();
    return records.length === expectedAudit.length && records.every((event, index) =>
      Object.keys(event).length === 3 && Object.isFrozen(event) &&
      [event.action, event.decision, event.outcome].every((value, field) =>
        value === expectedAudit[index][field]));
  } finally {
    binding.dispose();
    stop?.();
  }
}

window.runScreenOcrEngineFixture = async () => {
  for (const sample of samples) {
    if (!await checkSample(sample)) return false;
  }
  return true;
};
