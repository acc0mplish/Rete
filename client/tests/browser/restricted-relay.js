import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { RelayDiagnostics } from "../../src/components/RelayDiagnostics";
import { moduleText } from "../../src/lib/module-i18n";

const container = document.querySelector("main");
const root = createRoot(container);

window.relayFixture = {
  render(problem, lang, web, zoom) {
    document.documentElement.lang = lang;
    container.style.zoom = String(zoom);
    flushSync(() => root.render(createElement(RelayDiagnostics, { problem, lang, web })));
  },

  verify(cause, lang, web, zoom) {
    const details = container.querySelector("details");
    if (!details?.open || details.children.length !== 3) return false;

    const expected = [
      ["summary", moduleText("relayGuide.summary", lang)],
      ["p", moduleText(`relayGuide.${cause}`, lang)],
      ["p", moduleText(web ? "relayGuide.web" : "relayGuide.desktop", lang)],
    ];
    const guides = ["dns", "udp", "trust", "version"].map(
      (kind) => moduleText(`relayGuide.${kind}`, lang),
    );
    return new Set(guides).size === 4
      && moduleText("relayGuide.web", lang) !== moduleText("relayGuide.desktop", lang)
      && window.innerWidth === 320
      && Number(getComputedStyle(container).zoom) === zoom
      && document.documentElement.scrollWidth === 320
      && [...details.children].every((child, index) => {
        const [tag, text] = expected[index];
        const bounds = child.getBoundingClientRect();
        return child.localName === tag && child.textContent === text && child.innerText === text
          && bounds.width > 0 && bounds.height > 0 && bounds.left >= 0 && bounds.right <= 320;
      })
      && container.textContent === expected.map(([, text]) => text).join("");
  },
};
