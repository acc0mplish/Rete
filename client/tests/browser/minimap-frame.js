import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import ViewportMinimap from "../../src/components/ViewportMinimap";
import { createMinimapFrameCapability } from "../../src/lib/minimap-frame";
import { setLang } from "../../src/lib/i18n";

const host = document.getElementById("host");
const root = createRoot(document.getElementById("root"));
const hostRef = { current: host };
const screen = document.createElement("div");
Object.assign(screen.style, { width: "960px", height: "540px" });

function surface() {
  const canvas = document.createElement("canvas");
  canvas.width = 960;
  canvas.height = 540;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#228844";
  ctx.fillRect(0, 0, 960, 540);
  return canvas;
}

let source = surface();
screen.append(source);
host.append(screen);
let draws = 0;
const drawImage = CanvasRenderingContext2D.prototype.drawImage;
CanvasRenderingContext2D.prototype.drawImage = function (image, ...args) {
  if (image !== source || !this.canvas.classList.contains("rete-viewport-minimap-frame")) {
    throw new Error("Unexpected minimap surface");
  }
  draws++;
  return drawImage.call(this, image, ...args);
};

let revoke = () => {};
let allowed = true;
let frame;
function render(zoom, active, language) {
  setLang(language);
  flushSync(() => root.render(zoom > 1 && active
    ? createElement(ViewportMinimap, { hostRef, screen, frame })
    : null));
}

window.minimapFixture = {
  prepare(mode, zoom = 2, active = true, language = "en") {
    frame = undefined;
    if (mode === "approved") {
      allowed = true;
      frame = {
        sessionId: "synthetic",
        capability: createMinimapFrameCapability({
          sessionId: "synthetic", screen, canvas: source,
          isAuthorized: () => allowed,
          subscribeRevocation(callback) {
            revoke = callback;
            return () => { revoke = () => {}; };
          },
        }),
      };
    }
    render(zoom, active, language);
  },
  deactivate(zoom, active) { render(zoom, active, "en"); },
  withdraw() {
    allowed = false;
    revoke();
    return this.inspect();
  },
  replace() {
    const next = surface();
    source.replaceWith(next);
    source = next;
  },
  inspect() {
    const canvas = document.querySelector(".rete-viewport-minimap-frame");
    return { draws, visible: !!canvas && !canvas.hidden, size: canvas ? [canvas.width, canvas.height] : null };
  },
};
