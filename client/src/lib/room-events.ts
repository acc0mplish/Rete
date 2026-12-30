import type { RoomMembership } from "./room-gates.ts";

export type RoomActor = "host" | RoomMembership;
type ControlActor = Readonly<{
  role: "host" | "viewer";
  viewer: number | null;
  generation: number | null;
}>;
export type RoomControlEvent = Readonly<{
  sequence: number;
  at: string;
  from: ControlActor | null;
  to: ControlActor | null;
}>;

function describe(actor: RoomActor | null): ControlActor | null {
  if (actor === null) return null;
  return Object.freeze(actor === "host"
    ? { role: "host", viewer: null, generation: null }
    : { role: "viewer", viewer: actor.viewer, generation: actor.generation });
}

export function createRoomControlHistory() {
  const events: RoomControlEvent[] = [];
  let current: RoomActor | null = null;

  return {
    transition(next: RoomActor | null): boolean {
      if (next === current) return false;
      events.push(Object.freeze({
        sequence: events.length + 1,
        at: new Date().toISOString(),
        from: describe(current),
        to: describe(next),
      }));
      current = next;
      return true;
    },
    current: () => current,
    snapshot: () => Object.freeze(events.slice()),
  };
}

type TimelineActor = Readonly<Pick<RoomMembership, "viewer" | "generation">>;
type TimelineTransition = "approved" | "departed" | "revoked" | "expired" |
  "reader-invalidated" | "reader-unavailable" | "clock-invalid" | "generation-exhausted" |
  "host-closed" | "gate-denied";

export type RoomTimelineEvent = Readonly<{ sequence: number; at: number } & (
  { kind: "transition"; from: TimelineActor | null; to: TimelineActor | null; result: TimelineTransition } |
  { kind: "admission"; actor: TimelineActor; result: "authorized" | "denied" }
)>;

export type RoomHostHistoryEvent = RoomTimelineEvent | Readonly<{ sequence: number; at: number } & (
  { kind: "entry"; actor: TimelineActor; result: "joined" } |
  { kind: "leave"; actor: TimelineActor; result: Exclude<TimelineTransition, "approved" | "expired"> | "replaced" } |
  { kind: "demotion"; result: "demoted" } |
  { kind: "end"; result: Exclude<TimelineTransition, "approved" | "expired" | "departed" | "revoked" | "reader-invalidated"> }
)>;

const timelineCopy = {
  en: {
    title: "Room control timeline", empty: "No control events", viewer: "Viewer", generation: "join",
    none: "No controller", from: "From", to: "To",
    hostTitle: "Host room audit", hostEmpty: "No room events", joined: "Viewer joined",
    replaced: "Viewer replaced", demoted: "Host demoted control",
    left: "Viewer left", removed: "Membership revoked", ended: "Room ended",
    approved: "Host approved", departed: "Controller left", revoked: "Control revoked",
    expired: "Approval expired", "reader-invalidated": "Membership invalidated",
    "reader-unavailable": "Membership unavailable", "clock-invalid": "Clock unavailable",
    "generation-exhausted": "Room counter exhausted", "host-closed": "Host closed room",
    "gate-denied": "Room access denied", authorized: "Test action authorized", denied: "Test action denied",
  },
  ko: {
    title: "방 제어 기록", empty: "제어 기록 없음", viewer: "시청자", generation: "가입",
    none: "제어자 없음", from: "이전", to: "이후",
    hostTitle: "방장 감사 기록", hostEmpty: "방 기록 없음", joined: "시청자 입장",
    replaced: "시청자 교체", demoted: "방장 제어권 강등",
    left: "시청자 퇴장", removed: "참여 자격 회수", ended: "방 종료",
    approved: "방장 승인", departed: "제어자 퇴장", revoked: "제어권 회수",
    expired: "승인 만료", "reader-invalidated": "참여 자격 상실",
    "reader-unavailable": "참여 자격 확인 불가", "clock-invalid": "시각 확인 불가",
    "generation-exhausted": "방 번호 한도 도달", "host-closed": "방장 종료",
    "gate-denied": "방 접근 차단", authorized: "테스트 동작 허용", denied: "테스트 동작 거부",
  },
};

export function roomTimelineLabels(language: keyof typeof timelineCopy) {
  const labels = timelineCopy[language];
  const number = new Intl.NumberFormat(language);
  const clock = new Intl.NumberFormat(language, { style: "unit", unit: "millisecond" });
  const actor = (member: TimelineActor | null) => member === null ? labels.none :
    `${labels.viewer} ${number.format(member.viewer)} (${labels.generation} ${number.format(member.generation)})`;
  return { ...labels, actor, time: (at: number) => clock.format(at) };
}
