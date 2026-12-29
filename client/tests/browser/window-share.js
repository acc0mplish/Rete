import "../../src/styles.css";
import "../../src/components/management/klic.css";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { WindowShareReview } from "../../src/components/WindowShareReview";

const platform = new URLSearchParams(location.search).get("platform") ?? "windows";
const lang = (navigator.language || "").toLowerCase().startsWith("ko") ? "ko" : "en";
const title = "Quarterly plan";
const windows = [
  { applicationId: "com.example.notes", windowId: "win-101", generation: 3, title },
  { applicationId: "com.example.docs", windowId: "win-202", generation: 7, title },
  { applicationId: "com.example.notes", windowId: "win-303", generation: 1, title },
  { applicationId: "com.example.notes", windowId: "win-101", generation: 4, title },
];
const refreshWindows = [
  { applicationId: "com.example.notes", windowId: "win-101", generation: 5, title },
  { applicationId: "com.example.docs", windowId: "win-202", generation: 7, title },
];

const root = createRoot(document.getElementById("root"));
window.renderReview = (os = platform, list = windows) => {
  flushSync(() => root.render(createElement(WindowShareReview, {
    lang, platform: os, windows: list, refreshWindows,
  })));
};
window.renderReview();
window.checkRerenders = () => {
  const find = name => document.querySelector('[data-testid="window-share-' + name + '"]');
  const optionFor = ({ applicationId, windowId, generation }) =>
    [...find("review").querySelectorAll('input[type="radio"]')].find(input => {
      const meta = input.closest("label").querySelector(".window-share-review__meta").innerText;
      const values = meta.split(" / ").map(field => field.slice(field.indexOf(":") + 1).trim());
      return values.length === 3 && values[0] === applicationId &&
        values[1] === windowId && values[2] === String(generation);
    });
  window.renderReview("windows", []);
  let generation = 10;
  for (const [os, list] of [["linux", windows], ["windows", []], ["windows", refreshWindows],
    ["windows", windows.slice(0, 2)]]) {
    const observed = [{ ...windows[0], generation: generation++ }, ...windows.slice(1)];
    window.renderReview(platform, observed);
    flushSync(() => find("option-0").click());
    flushSync(() => find("start").click());
    const input = find("input"), frame = find("frame");
    flushSync(() => input.click());
    flushSync(() => frame.click());
    window.renderReview(os, list);
    input.click();
    frame.click();
    if (find("input") || find("frame") || find("queue") || !find("start").disabled ||
        !find("reselect") || find("discarded")?.textContent.match(/\d+/g)?.join() !== "1,1") throw new Error("Stale window survived prop change");
    window.renderReview(platform, observed);
    window.renderReview(platform, observed.map(item => ({ ...item })));
    if (optionFor(observed[0])) {
      throw new Error("Retired generation reappeared");
    }
    if (!find("start").disabled || find("queue")) throw new Error("Approval revived");
  }
  const a = { ...windows[0], windowId: "still-current" };
  const b = { ...windows[1], windowId: "other-current" };
  window.renderReview("windows", [a]);
  flushSync(() => find("option-0").click());
  for (const list of [[a, b], [b, a]]) {
    flushSync(() => find("start").click());
    if (!find("frame")) throw new Error("Fresh approval did not start sharing");
    window.renderReview("windows", list);
    window.renderReview("windows", list.map(item => ({ ...item })));
    const option = optionFor(a);
    if (!option || option !== find("option-" + list.indexOf(a)) || !optionFor(b) ||
        option.checked || option.matches(":disabled") || !find("start").disabled ||
        find("frame") || !find("reselect")) throw new Error("Invalid catalog refresh");
    flushSync(() => option.click());
    if (!optionFor(a)?.checked || find("start").disabled) throw new Error("Current generation retired");
  }
  window.renderReview("windows", []);
};
