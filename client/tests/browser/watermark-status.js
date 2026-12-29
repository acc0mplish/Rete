import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { WatermarkStatus } from "../../src/components/WatermarkStatus";

const root = createRoot(document.getElementById("root"));
const language = document.documentElement.lang;

window.showWatermarkStatus = (status) => {
  root.render(createElement(WatermarkStatus, { status, language }));
};
window.showWatermarkStatus("applied");
