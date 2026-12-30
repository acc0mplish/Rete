import "../../src/styles.css";
import "../../src/components/management/klic.css";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { createSessionQuality } from "../../management/sessionQuality.ts";
import { SessionQuality } from "../../src/components/management/SessionQuality.tsx";

const root = createRoot(document.getElementById("root"));
const requests = [];
let authority;
let source;
const readSessionQuality = (principal, assignmentId) => new Promise(resolve => {
  if (principal !== authority.principal || assignmentId !== authority.assignmentId) {
    throw new Error("Wrong fixture caller");
  }
  requests.push({ resolve, source, principal, assignmentId });
});

window.qualityFixture = {
  render(language, scenario) {
    if (scenario === "new") {
      authority = Object.freeze({
        principal: Object.freeze({ operatorId: "private-operator" }),
        assignmentId: "private-assignment", sessionId: "private-session", expiresAt: Date.now() + 60_000,
      });
      source = createSessionQuality(authority);
    }
    if (scenario === "withdrawn") source.revoke();
    if (scenario === "stopped") source.stop();
    const hidden = scenario === "withdrawn" || scenario === "stopped";
    flushSync(() => root.render(createElement(SessionQuality, {
      language, authority: hidden ? null : authority, readSessionQuality,
      principal: scenario === "other" ? { ...authority.principal } : authority.principal,
      activeSessionId: scenario === "mismatch" ? "another-session" : authority.sessionId,
    })));
  },
  count: () => requests.length,
  async finish(index, rttMs, scenario = "current") {
    const request = requests[index];
    const raw = { observedAt: Date.now(), rttMs, lossPermille: 10, codec: "h264", screen: "private-screen" };
    request.source.publish(raw);
    const result = scenario === "late" ? raw : request.source.readSessionQuality(request.principal, request.assignmentId);
    request.resolve(result);
    await Promise.resolve();
  },
};
window.qualityFixture.render("en", "new");
