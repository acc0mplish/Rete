import { useEffect, useState } from "react";
import { openLocalRoom } from "../lib/room.ts";
import type { RoomHost } from "../lib/room.ts";
import type { RoomDelivery } from "../lib/room-fanout.ts";
import type { RoomViewer } from "../lib/room-gates.ts";
import type { RoomCloseCause, RoomReader } from "../lib/room-reader.ts";
import "./roomView.css";

const VIEWERS = [1, 2, 3] as const;
const FIXTURE_GATES = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};

const copy = {
  en: {
    title: "Local viewing room", description: "Simulation with generated shapes and three view-only viewers.",
    approve: "Opt in and invite three viewers", publish: "Generate frame", close: "Close room",
    viewer: "Viewer", revoke: "Revoke viewing", disconnect: "Disconnect", replace: "Invite replacement",
    hold: "Pause reading", resume: "Resume reading", empty: "No frame", frame: "Generated frame",
    pending: "Queued", dropped: "Dropped", stale: "Stale frame ignored",
    causes: {
      revoked: "Viewing revoked", disconnected: "Viewer disconnected", replaced: "Viewer replaced",
      "host-closed": "Host closed the room", "gate-denied": "Viewing gate denied",
    },
  },
  ko: {
    title: "로컬 시청 방", description: "생성 도형과 보기 전용 시청자 세 명을 사용하는 시뮬레이션입니다.",
    approve: "동의하고 시청자 세 명 초대", publish: "프레임 생성", close: "방 닫기",
    viewer: "시청자", revoke: "시청 권한 회수", disconnect: "연결 해제", replace: "교체 시청자 초대",
    hold: "읽기 일시 정지", resume: "읽기 재개", empty: "프레임 없음", frame: "생성 프레임",
    pending: "대기", dropped: "폐기", stale: "오래된 프레임 무시",
    causes: {
      revoked: "시청 권한이 회수됨", disconnected: "시청자 연결이 해제됨", replaced: "시청자가 교체됨",
      "host-closed": "호스트가 방을 닫음", "gate-denied": "시청 조건이 거부됨",
    },
  },
};

type ViewerState = {
  reader: RoomReader;
  delivery?: RoomDelivery;
  held?: boolean;
  previousCause?: RoomCloseCause;
  stale?: boolean;
};

export function RoomView({ language }: { language: keyof typeof copy }) {
  const text = copy[language];
  const [host, setHost] = useState<RoomHost>();
  const [viewers, setViewers] = useState<ViewerState[]>([]);
  useEffect(() => () => host?.close(), [host]);

  function start() {
    const room = openLocalRoom(true, FIXTURE_GATES);
    if (!room) return;
    const readers = VIEWERS.map(viewer => room.invite(viewer, "view-only"));
    const invited = readers.filter(reader => reader !== undefined);
    if (invited.length !== VIEWERS.length) {
      room.close();
      return;
    }
    setHost(room);
    setViewers(invited.map(reader => ({ reader })));
  }

  function read(state: ViewerState): ViewerState {
    const { reader } = state;
    let delivery = state.delivery;
    for (let reply = reader.read(reader.membership); reply; reply = reader.read(reader.membership)) {
      delivery = reply;
    }
    return { ...state, delivery };
  }

  function publish() {
    if (!host?.publish()) return;
    setViewers(viewers.map(state => state.held ? state : read(state)));
  }

  function remove(state: ViewerState, reason: "revoked" | "disconnected") {
    if (!host?.remove(state.reader.membership, reason)) return;
    setViewers(viewers.map(item => item === state ? { reader: state.reader } : item));
  }

  function replace(state: ViewerState, viewer: RoomViewer) {
    const reader = host?.invite(viewer, "view-only");
    if (!reader) return;
    setViewers(viewers.map(item => item === state ? {
      reader,
      previousCause: state.reader.snapshot().cause ?? undefined,
      stale: state.delivery !== undefined && !reader.isCurrent(state.delivery),
    } : item));
  }

  function close() {
    host?.close();
    setViewers(viewers.map(state => ({ reader: state.reader })));
  }

  const cause = host?.closeCause();
  return (
    <section className="room-view" lang={language} aria-label={text.title}>
      <h2>{text.title}</h2>
      <p>{text.description}</p>
      {!host && <button type="button" onClick={start}>{text.approve}</button>}
      {host && !cause && <div className="room-view__actions">
        <button type="button" onClick={publish}>{text.publish}</button>
        <button type="button" onClick={close}>{text.close}</button>
      </div>}
      {cause && <p role="status">{text.causes[cause]}</p>}
      {viewers.map(state => {
        const { reader, delivery } = state;
        const { viewer } = reader.membership;
        const snapshot = reader.snapshot();
        const frame = delivery && reader.isCurrent(delivery) ? delivery.frame : undefined;
        return (
          <section className="room-view__viewer" key={viewer} aria-label={text.viewer + " " + viewer}>
            <h3>{text.viewer} {viewer}</h3>
            {snapshot.cause && snapshot.cause !== cause && <p role="status">{text.causes[snapshot.cause]}</p>}
            {state.previousCause && <p role="status">{text.causes[state.previousCause]}</p>}
            {state.stale && <p role="status">{text.stale}</p>}
            {frame ? (
              <svg role="img" aria-label={text.frame + " " + frame.sequence} viewBox="0 0 6 4">
                <rect x={frame.column} y={frame.row} width="1" height="1" />
              </svg>
            ) : <p>{text.empty}</p>}
            <p>{text.pending} {snapshot.pending} · {text.dropped} {snapshot.dropped}</p>
            {!cause && <div className="room-view__actions">
              {!snapshot.cause && <>
                <button type="button" onClick={() => {
                  const next = state.held ? read({ ...state, held: false }) : { ...state, held: true };
                  setViewers(viewers.map(item => item === state ? next : item));
                }}>{state.held ? text.resume : text.hold}</button>
                <button type="button" onClick={() => remove(state, "revoked")}>{text.revoke}</button>
                <button type="button" onClick={() => remove(state, "disconnected")}>{text.disconnect}</button>
              </>}
              <button type="button" onClick={() => replace(state, viewer)}>{text.replace}</button>
            </div>}
          </section>
        );
      })}
    </section>
  );
}
