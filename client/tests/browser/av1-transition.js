import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import ColorModeStatus from "../../src/components/ColorModeStatus.tsx";
import { CODEC_LABEL } from "../../src/lib/presets.ts";
import { setLang } from "../../src/lib/i18n.ts";
import { COLOR_MODE_TIER } from "../../src/lib/color-mode.ts";
import { loadLocalAv1HighTransition } from "../../src/modules/av1-high-entry.ts";
import "../../src/components/management/klic.css";

const copy = {
  en: {
    title: "Color transition", select: "Select AV1 High", color: "Color accurate",
    sdr: "SDR fallback", fallback: "Fallback codec", unknown: "Unavailable",
    bandwidth: "Bandwidth", congested: "Congested", clear: "Clear", pending: "Unreported",
    hostPending: "Waiting for host support", hostMissing: "Host lacks AV1 High",
    selectAgain: "Select AV1 High again", requestPending: "Waiting for approval",
    reportPending: "Waiting for encoder report",
  },
  ko: {
    title: "색정확 모드 전환", select: "AV1 High 선택", color: "색정확 모드",
    sdr: "SDR 대체", fallback: "대체 코덱", unknown: "사용 불가",
    bandwidth: "대역폭", congested: "혼잡", clear: "여유", pending: "보고 없음",
    hostPending: "호스트 지원 확인 대기", hostMissing: "호스트가 AV1 High를 지원하지 않음",
    selectAgain: "AV1 High 다시 선택", requestPending: "승인 대기",
    reportPending: "인코더 보고 대기",
  },
};

const root = createRoot(document.querySelector("#root"));
const entry = await loadLocalAv1HighTransition();
if (!entry) throw new Error("Synthetic transition is not enabled");

let model;
let sequence;
let attempt;
let messages;

function render() {
  const status = model.status();
  root.render(h("main", { className: "rete-ms" },
    h("h1", null, messages.title),
    h("button", { onClick: () => { attempt = model.select(true); render(); } }, messages.select),
    h("p", { role: "status", "data-testid": "mode" }, messages[status.mode]),
    h("p", { "data-testid": "reason" }, messages[status.reason] ?? ""),
    h("dl", null,
      h("dt", null, messages.bandwidth),
      h("dd", { "data-testid": "bandwidth" }, messages[status.bandwidth === "unknown" ? "pending" : status.bandwidth]),
      h("dt", null, messages.fallback),
      h("dd", { "data-testid": "fallback" }, CODEC_LABEL[status.fallbackCodec] ?? messages.unknown),
    ),
    h(ColorModeStatus, { evidence: status.diagnostic, detailed: true }),
  ));
}

export function reset(language) {
  document.documentElement.lang = language;
  setLang(language);
  messages = copy[language];
  model = entry.createAv1HighTransition(1, {
    feature: "1", profile: "controller", ownersEnabled: true,
    runtimeEligible: true, policy: "allow", tier: COLOR_MODE_TIER,
  });
  sequence = 0;
  attempt = null;
  render();
}

export function sample(event) {
  model.sample({ sequence: ++sequence, connection: 1, attempt, ...event });
  render();
}

export function currentAttempt() {
  return attempt;
}
