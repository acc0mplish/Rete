import { createElement } from "react";
import { createRoot } from "react-dom/client";
import TerminalOwnership from "../../src/components/TerminalOwnership";
import { createTerminalLifecycle } from "../../src/lib/terminal-lifecycle";
import { TerminalSession } from "../../src/lib/terminal";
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
  async exerciseSession(scenario = "expiry") {
    const revokeDuringSend = scenario === true;
    const disconnects = [];
    const live = new Set();
    let release;
    let connected = 0;
    const pending = ["pending", "grant", "dispose", "replacement"].includes(scenario);
    const terminalToken = "fixture-terminal";
    const callbacks = [];
    const opens = [];
    let inputs = 0;
    let freshOpens = 0;
    let now = 100;
    let grantAllows = true;
    const link = {
      transportEpoch: 1,
      async connect(_code, _options, _view, onEvent) {
        callbacks.push(onEvent);
        onEvent({ type: "terminalAvailable", terminals: [{ number: 1, token: terminalToken }] });
        const sid = callbacks.length;
        if (pending) await new Promise((resolve) => { release = resolve; });
        if (link.transportEpoch === 1) live.add(sid);
        return { sid, resume: [1], hostKey: "fixture-key", safety: "",
          hostName: "fixture", hostOs: "fixture" };
      },
      async command(command) {
        if (command.cmd === "disconnect") {
          disconnects.push(command.sid);
          live.delete(command.sid);
        }
        if (command.cmd === "terminalOpen") {
          if (command.resume?.token !== terminalToken) freshOpens++;
          opens.push(command.term);
        }
        if (command.cmd === "terminalInput") {
          inputs++;
          if (revokeDuringSend) grantAllows = false;
        }
      },
    };
    token = controller.start("fixture-window");
    const session = new TerminalSession({ server: "fixture", link }, "123456", undefined, undefined, {
      controller, window: token, binding: origin, terminalToken, now: () => now,
      current: (scope) => ({ scope, binding: origin, ownerId: origin.assigneeId,
        policyAllows: true, grantAllows, expiresAt: 200 }),
    });
    session.onConnected = () => connected++;
    const opened = (attempt, response = terminalToken) => callbacks[attempt]({
      type: "terminalOpened", term: opens[attempt] ?? 1, token: response,
      number: 1, offset: 0, replay: 0, resumed: true,
    });
    const symbol = String.fromCodePoint(0x25c6);
    let staleIgnored = false;
    try {
      const opening = session.open();
      if (pending) {
        if (scenario === "grant") grantAllows = false;
        else if (scenario === "dispose") session.dispose();
        else controller.revoke();
        if (scenario === "replacement") link.transportEpoch++;
        release();
      }
      await opening;
      if (!pending) opened(0, scenario === "mismatch" ? "other" : terminalToken);
      if (revokeDuringSend) session.input(symbol.repeat(70_000));
      if (scenario === "active") controller.revoke();
      if (scenario === "activeDispose") session.dispose();
      if (scenario === "expiry") {
        session.input(symbol);
        session.reconnect();
        await Promise.resolve();
        opened(0);
        session.input(symbol);
        staleIgnored = session.termState === "opening" && inputs === 1;
        opened(1);
        session.input(symbol);
        now = 200;
        session.input(symbol);
      }
      if (session.sid !== null || session.state !== "closed" || live.size || session.termState === "open") {
        throw Error("Connection survived assignment teardown");
      }
      for (const [index, callback] of callbacks.entries()) {
        opened(index);
        callback({ type: "closed", retry: true, reason: { kind: "serverLost" } });
      }
      session.reconnect();
      session.restart();
      session.input(symbol);
      await Promise.resolve();
      return {
        opens: opens.length, inputs, connects: callbacks.length, connected, staleIgnored,
        freshOpens, disconnects, live: live.size, state: session.state, sid: session.sid,
        failed: session.termState === "failed" && session.termError?.error === "unavailable",
        cleared: !session.pendingConnect && session.token === null && session.resume === null
          && !session.assignment.engaged() && !session.assignment.matchesToken(terminalToken),
        ended: controller.getSnapshot().phase === "terminated",
      };
    } finally {
      session.dispose();
      if (live.size || session.sid !== null || session.state !== "closed") throw Error("Zombie session");
    }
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
