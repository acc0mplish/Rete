import "../../src/styles.css";
import "../../src/components/management/klic.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { RolloutReview } from "../../src/components/management/RolloutReview.tsx";

const { initial, recorded, retryId } = __ROLLOUT_REVIEW_SAMPLE__;
const locale = navigator.language.startsWith("ko") ? "ko" : "en";
const root = createRoot(document.getElementById("root"));
const requests = [];
const pending = [];
const authorized = { principalId: initial.principalId, scopeRevision: initial.scopeRevision };
document.documentElement.lang = locale;

function render(projection = initial, scope = authorized) {
  root.render(createElement(RolloutReview, {
    locale, projection, scope,
    newOperationId: () => retryId,
    onConfirm(parentId, request, signal) {
      requests.push({ parentId, request, frozen: Object.isFrozen(request) &&
        Object.isFrozen(request.targets) && request.targets.every(Object.isFrozen) });
      return new Promise((resolve, reject) => pending.push({ resolve, reject, signal }));
    },
  }));
}

window.rolloutReview = {
  requests, initial, retryId,
  aborted: index => pending[index].signal.aborted,
  finish: index => pending[index].resolve(),
  reject: index => pending[index].reject(new Error("stale-rollout-review")),
  revoke: () => render(initial, null),
  restore: () => render(),
  refresh: () => render(recorded),
};

render();
