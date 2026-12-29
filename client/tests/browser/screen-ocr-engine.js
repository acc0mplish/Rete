import { createSyntheticCaptureCapability } from "../../src/lib/capture-access.ts";
import { observeOcrCapability } from "../../src/lib/ocr-policy.ts";
import { bindScreenOcr, platformOcrAdapter } from "../../src/lib/screen-ocr.ts";

export const approvedProfile = {
  current: () => ({
    enabled: true, organizationAllows: true, licenseAllows: true, localRecognitionAvailable: true,
  }),
  subscribe: () => () => {},
};

export function createEngineRecognizer(inspect = value => value) {
  return platformOcrAdapter({
    async detect(image) {
      let pixels = "";
      for (let offset = 0; offset < image.data.length; offset += 4) {
        pixels += image.data[offset] < 128 ? "\x00" : "\xff";
      }
      const rawValue = await window.detectSyntheticOcr(image.width, image.height, btoa(pixels));
      return [{ rawValue: await inspect(rawValue) }];
    },
  });
}

window.runScreenOcrEngineFixture = async () => {
  const expected = "HELLO WORLD";
  const canvas = document.querySelector("canvas");
  const context = canvas.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#000";
  context.font = "bold 64px Arial, sans-serif";
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(expected, canvas.width / 2, canvas.height / 2);

  const scope = { sessionId: "fixture", surfaceId: "synthetic", grantId: "engine" };
  let state = {
    scope, canvas, active: true, captureConsent: "allow", captureModule: "allow",
    copyPolicy: "deny", copyModule: "deny", protection: "clear",
  };
  const listeners = new Set();
  const capability = createSyntheticCaptureCapability({
    scope, canvas, current: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });

  const recognizer = createEngineRecognizer();
  const region = { x: 0, y: 0, width: canvas.width, height: canvas.height };
  let view;
  let approved;
  const stop = observeOcrCapability(capability, approvedProfile, next => { approved = next; });
  const binding = bindScreenOcr({ scope, capability: approved, recognizer }, next => { view = next; });
  try {
    binding.setOptIn(true);
    if (await binding.recognize(region) !== "recognized" || view.text !== expected) return false;

    state = { ...state, captureConsent: "deny" };
    for (const listener of listeners) listener();
    if (view.text !== "" || view.status !== "consent") return false;

    return await binding.recognize(region) === "consent" && view.text === "";
  } finally {
    binding.dispose();
    stop?.();
    view = undefined;
  }
};
