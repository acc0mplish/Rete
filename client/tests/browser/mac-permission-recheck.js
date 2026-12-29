import "../../src/styles.css";
import "../../src/glass.css";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { MacPermissionCheck } from "../../src/components/MacPermissionCheck";
import { checkMacPermissions } from "../../src/lib/mac-permission-check";

const root = createRoot(document.getElementById("root"));
const calls = [];
const pending = { check: null, review: null };
let viewOnly = false;

function defer(kind) {
  if (pending[kind]) throw new Error(`Duplicate ${kind} request`);
  return new Promise((resolve, reject) => {
    pending[kind] = { resolve, reject };
  });
}

function render() {
  flushSync(() => root.render(createElement(MacPermissionCheck, {
    viewOnly,
    check: () => checkMacPermissions((command, args) => {
      calls.push([command, args]);
      return defer("check");
    }),
    onReview: (pane) => {
      calls.push(["review", pane]);
      return defer("review");
    },
  })));
}

window.permissionFixture = {
  calls,
  render,
  leave() {
    flushSync(() => root.render(null));
  },
  setViewOnly(enabled) {
    viewOnly = enabled;
    render();
  },
  async finish({ kind = "check", value, fail = false }) {
    const request = pending[kind];
    if (!request) throw new Error(`No pending ${kind} request`);
    pending[kind] = null;
    if (fail) request.reject(new Error("Synthetic failure"));
    else request.resolve(value);
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  },
};
render();
