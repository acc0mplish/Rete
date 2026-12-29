import { createElement } from "react";
import { createRoot } from "react-dom/client";
import TerminalOwnership from "../../src/components/TerminalOwnership";
import { createTerminalLifecycle } from "../../src/lib/terminal-lifecycle";
import { setLang } from "../../src/lib/i18n";

// Expected UI copy is independent of the product translations.
const expectedCopy = {
  "en": {
    "title": "Terminal ownership", "assignee": "Assignee", "organization": "Organization",
    "target": "Target", "generation": "Approval generation", "approvedKind": "Approved",
    "startedKind": "Started", "endedKind": "Ended", "resumedKind": "Resumed",
    "approved": "Approved. The session has not started.", "active": "Session active.",
    "disconnected": "Disconnected. Resume is available when ownership matches.",
    "resuming": "Disconnected. Waiting for the host's resume response.",
    "terminated": "Session terminated.",
    "expired": "Approval expired. The session is terminated.",
    "revoked": "Access revoked. The session is terminated.",
    "hostEnded": "The host ended the session.",
  },
  "ko": {
    "title": "터미널 담당자", "assignee": "담당자", "organization": "조직",
    "target": "대상", "generation": "승인 세대", "approvedKind": "승인",
    "startedKind": "시작", "endedKind": "종료", "resumedKind": "재개",
    "approved": "승인되었습니다. 세션은 아직 시작되지 않았습니다.",
    "active": "세션이 활성 상태입니다.",
    "disconnected": "연결이 끊어졌습니다. 담당자와 승인 정보가 일치하면 재개할 수 있습니다.",
    "resuming": "연결이 끊어졌습니다. 호스트의 재개 응답을 기다리는 중입니다.",
    "terminated": "세션이 종료되었습니다.",
    "expired": "승인이 만료되어 세션이 종료되었습니다.",
    "revoked": "접근이 회수되어 세션이 종료되었습니다.",
    "hostEnded": "호스트가 세션을 종료했습니다.",
  },
};

const root = createRoot(document.getElementById("root"));
const template = {
  assigneeId: "assignee-alpha",
  organizationId: "org-alpha",
  targetId: "target-alpha",
  approvalGeneration: 1,
};

let controller;
let origin = template;
let token = null;
let previous = null;
let attemptId = null;

function binding(patch = {}) {
  return { ...origin, ...patch };
}

function remember(result) {
  if (!result.ok) return result;
  attemptId = result.attemptId;
  return { ok: true };
}

window.terminalOwnershipFixture = {
  expectedCopy: (lang) => expectedCopy[lang],
  prepare(language, patch = {}) {
    setLang(language);
    origin = { ...template, ...patch };
    controller = createTerminalLifecycle(origin);
    token = null;
    previous = null;
    attemptId = null;
    root.render(createElement(TerminalOwnership, { controller }));
    return true;
  },
  start() {
    token = controller.start("window-1");
    previous = null;
    return token;
  },
  disconnect() {
    return controller.disconnect(token);
  },
  terminate() {
    return controller.terminate(token);
  },
  requestResume(patch = {}) {
    return remember(controller.requestResume("window-2", binding(patch)));
  },
  respond(granted) {
    const result = controller.receiveResume(attemptId, granted);
    if (result.accepted && result.resumed) {
      previous = token;
      token = result.window;
    }
    return result;
  },
  assign(assigneeId, approvalGeneration) {
    return controller.assign(assigneeId, approvalGeneration);
  },
  expire() {
    return controller.expire();
  },
  revoke() {
    return controller.revoke();
  },
  hostEnd() {
    return controller.hostEnd();
  },
  input(data, old = false) {
    return controller.input(old ? previous : token, data);
  },
  output(data, old = false) {
    return controller.output(old ? previous : token, data);
  },
  snapshot() {
    const state = controller.getSnapshot();
    return {
      phase: state.phase,
      pendingResume: state.pendingResume,
      endReason: state.endReason,
      ownershipStatus: state.ownership.status,
      binding: state.ownership.binding,
      summaries: state.summaries.map((entry) => entry.kind),
    };
  },
};
