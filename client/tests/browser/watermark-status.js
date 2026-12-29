import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { loadWatermarkEntry } from "../../src/modules/watermark-entry";

if (!loadWatermarkEntry) throw new Error("Watermark preview fixture requires build opt-in");

loadWatermarkEntry().then(({ WatermarkStatus }) => {
  const root = createRoot(document.getElementById("root"));
  const language = document.documentElement.lang;
  window.showWatermarkStatus = (status) => {
    root.render(createElement(WatermarkStatus, { status, language }));
  };
  window.showWatermarkStatus("applied");
});
