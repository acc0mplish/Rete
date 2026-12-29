import "../../src/components/management/klic.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { SupportQueue } from "../../src/components/management/SupportQueue.tsx";

const root = createRoot(document.getElementById("root"));
const calls = [];
const replies = [];
const site = "fixture-site";
const at = "2026-12-30T00:00:00.000Z";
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
  finish(index, stage, deviceId) {
    const actions = ["open", "claim", "controller-ack", "host-ack"].slice(0, stage + 1);
    replies[index].resolve({
      site, reviewRevision: "review-" + index,
      items: [{
        deviceId, site, generation: 2, revision: "item-" + index,
        assigned: stage >= 1, assignedToYou: stage >= 1, controllerAcknowledged: stage >= 2,
        hostAcknowledged: stage >= 3, priorRevoked: false, hostConfirmedStop: false, historical: false,
        actions: stage === 0 ? ["claim"] : stage === 1 ? ["controller-ack"] : [],
        events: actions.map(action => ({ action, at })),
      }],
    });
  },
};

render("first", "ko");
