import "../../src/styles.css";
import "../../src/glass.css";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { WindowsLocalReadinessPanel } from "../../src/components/WindowsLocalReadiness";

const root = createRoot(document.getElementById("root"));
let calls = 0;
let pending;

function check() {
  calls += 1;
  if (pending) throw new Error("Overlapping readiness checks");
  return new Promise((resolve, reject) => {
    pending = { resolve, reject };
  });
}

window.readinessFixture = {
  get calls() {
    return calls;
  },
  async finish({ value, fail = false }) {
    if (!pending) throw new Error("No pending readiness check");
    const { resolve, reject } = pending;
    pending = undefined;
    if (fail) reject(new Error("Synthetic readiness failure"));
    else resolve(value);
  },
};

flushSync(() => root.render(createElement(WindowsLocalReadinessPanel, { check })));
