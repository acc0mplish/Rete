import { useId } from "react";
import { readGuestReceipt } from "../lib/guest-actions.ts";
import "./guestSurfaceGrade.css";

const copy = {
  en: {
    title: "Web guest access",
    view: "Viewing only by default",
    basic: "The basic indicator requires host approval.",
    higher: "Device, file and shell actions are unavailable.",
    allow: "Allowed",
    deny: "Denied",
    approved: "Current host approval confirmed.",
    "approval-required": "Current host approval required.",
    "binding-stale": "Tab, room participation or sign-in is no longer valid.",
    "outside-web-grade": "This action is outside web guest access.",
    "unknown-action": "Unrecognized action.",
    invalid: "Decision unavailable.",
  },
  ko: {
    title: "웹 게스트 접근",
    view: "기본은 보기 전용",
    basic: "기본 표시에는 호스트 승인이 필요합니다.",
    higher: "장치, 파일, 셸 작업은 사용할 수 없습니다.",
    allow: "허용",
    deny: "거부",
    approved: "현재 호스트 승인을 확인했습니다.",
    "approval-required": "현재 호스트 승인이 필요합니다.",
    "binding-stale": "탭, 룸 참여 또는 로그인이 더 이상 유효하지 않습니다.",
    "outside-web-grade": "웹 게스트 접근 범위를 벗어난 작업입니다.",
    "unknown-action": "알 수 없는 작업입니다.",
    invalid: "판정을 표시할 수 없습니다.",
  },
} as const;

export function GuestSurfaceGrade({ language, receipt }: { language: keyof typeof copy; receipt?: unknown }) {
  const title = useId();
  const labels = copy[language];
  const result = readGuestReceipt(receipt);

  return (
    <section className="guest-surface-grade" lang={language} aria-labelledby={title}>
      <h2 id={title}>{labels.title}</h2>
      <p>{labels.view}</p>
      <p>{labels.basic}</p>
      <p>{labels.higher}</p>
      <p role="status">
        {result ? `${labels[result.decision]}. ${labels[result.reason]}` : receipt !== undefined && labels.invalid}
      </p>
    </section>
  );
}
