import "../../src/components/management/klic.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { SupportQueue } from "../../src/components/management/SupportQueue.tsx";

const root = createRoot(document.getElementById("root"));
const calls = [];
const replies = [];
const site = "a";
const request = (kind, input, signal) => new Promise((resolve, reject) => {
  calls.push({ kind, input });
  replies.push({ resolve, reject, signal });
});
const callbacks = {
  list: (scope, signal) => request("list", scope, signal),
  mutate: (command, signal) => request("mutate", command, signal),
};

function render(viewerRevision, language) {
  root.render(createElement(SupportQueue, {
    access: viewerRevision === null ? null : { viewerRevision, site }, callbacks, language,
  }));
}

window.queueFixture = {
  calls, render,
  aborted: index => replies[index]?.signal.aborted,
  deny: index => replies[index].reject(new Error("private account diagnostic")),
  finish(index, snapshot) {
    replies[index].resolve(globalThis.queueFixtureData[snapshot]);
  },
};

render("first", "ko");
