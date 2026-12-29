import { CursorEcho } from "../../src/lib/cursor-echo.ts";
import { canDisplayCursorEcho, CURSOR_ECHO_DECISION } from "../../src/lib/cursor-echo-module.ts";
import catalog from "../../../crates/rete-module/seeds/ux-candidates.json";
import matrix from "../../../crates/rete-module/seeds/profile_matrix.json";

const surface = "fixture";
const absolute = { surface, mode: "absolute", clicking: false, dragging: false };
const isolatedLab = import.meta.env.RETE_CURSOR_ECHO_LAB_FIXTURE === true &&
  window.location.origin === "http://cursor-echo.test";
const echo = new CursorEcho();
echo.setContext(absolute);

const actual = document.querySelector("#actual");
const predicted = document.querySelector("#predicted");
const hits = [];
for (const target of document.querySelectorAll("button")) {
  target.addEventListener("click", (event) => {
    hits.push([target.id, event.isTrusted, event.clientX, event.clientY]);
  });
}

let now = 0;
let localSelection = false;
let lab = {};

function updateDisplayGate() {
  echo.setEnabled(canDisplayCursorEcho(catalog, matrix, {
    ...lab,
    scope: isolatedLab ? "isolated-lab" : "product",
    localSelection,
  }));
  render();
}

function place(marker, point) {
  marker.hidden = !point;
  if (point) {
    marker.style.left = `${point.x}px`;
    marker.style.top = `${point.y}px`;
  }
}

function render() {
  const frame = echo.display(now);
  place(actual, frame?.received);
  place(predicted, frame?.predicted ? frame.displayed : undefined);
}

window.cursorFixture = {
  sample(x, capturedMs) {
    now = capturedMs + 10;
    echo.receive({ surface, x, y: 100, capturedMs });
    render();
  },
  setEnabled(enabled) {
    localSelection = enabled;
    updateDisplayGate();
  },
  configureLab(options) {
    lab = options;
    updateDisplayGate();
  },
  setMode(mode) {
    echo.setContext({ ...absolute, mode });
    render();
  },
  hits,
  decision: CURSOR_ECHO_DECISION,
};
