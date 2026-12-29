import { createElement, Fragment } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import ClipboardFiles from "../../src/modules/entries/clipboard-files.tsx";
import ClipboardTextImage, { createClipboardTransfer } from "../../src/modules/entries/clipboard-text-image.tsx";

const root = createRoot(document.getElementById("root"));
const grants = {
  text: { "to-host": true, "to-controller": true },
  image: { "to-host": true, "to-controller": true },
  file: { "to-host": true, "to-controller": true },
};

let prepares = 0;
const transfer = createClipboardTransfer({
  async prepare() {
    prepares++;
    throw new Error("Rendering must never prepare a transfer");
  },
  audit() { throw new Error("Rendering must never audit a transfer"); },
});

function update(platform, consent) {
  transfer.update({
    scope: { sessionId: "synthetic", targetId: "target", generation: 1 },
    platform, active: true, consent, capabilities: grants, policy: grants,
  });
}

window.clipboardFixture = {
  show(lang, platform) {
    update(platform, true);
    flushSync(() => root.render(createElement(Fragment, null,
      createElement(ClipboardTextImage, { transfer, lang }),
      createElement(ClipboardFiles, { transfer, lang }),
    )));
  },
  revoke(platform) { update(platform, false); },
  clear() { transfer.update(); },
  prepares() { return prepares; },
};
