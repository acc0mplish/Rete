import { CursorEcho } from "../../src/lib/cursor-echo.ts";

const surface = "fixture";
const absolute = { surface, mode: "absolute", clicking: false, dragging: false };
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
    echo.setEnabled(enabled);
    render();
  },
  setMode(mode) {
    echo.setContext({ ...absolute, mode });
    render();
  },
  hits,
};
