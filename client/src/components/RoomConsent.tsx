import { useId, useSyncExternalStore } from "react";
import type { LocalRoomConsent } from "../lib/room-consent.ts";
import type { RoomActor } from "../lib/room-events.ts";
import "./roomConsent.css";

const copy = {
  en: {
    title: "Room recording consent", ready: "Recording eligible", waiting: "Recording ineligible",
    closed: "Room closed", denied: "Room gate denied", host: "Host", viewer: "Viewer",
    registration: "Registration", grant: "Give consent", revoke: "Withdraw consent",
    given: "Consented", pending: "Consent pending", ineligible: "Ineligible",
    history: "Simulated control history", empty: "No control transitions", idle: "No controller",
  },
  ko: {
    title: "방 녹화 동의", ready: "녹화 가능 조건 충족", waiting: "녹화 가능 조건 미충족",
    closed: "방이 닫힘", denied: "방 허용 조건 미충족", host: "호스트", viewer: "시청자",
    registration: "등록", grant: "동의하기", revoke: "동의 철회",
    given: "동의함", pending: "동의 대기", ineligible: "자격 없음",
    history: "모의 제어 이력", empty: "제어 전환 없음", idle: "제어자 없음",
  },
} as const;

export function RoomConsent({ room, language }: {
  room: LocalRoomConsent;
  language: keyof typeof copy;
}) {
  const state = useSyncExternalStore(room.subscribe, room.snapshot);
  const labels = copy[language];
  const id = useId();
  const timeFormat = new Intl.DateTimeFormat(language === "ko" ? "ko-KR" : "en-US", {
    dateStyle: "medium", timeStyle: "medium", timeZone: language === "ko" ? "Asia/Seoul" : "UTC",
  });
  const actorName = (actor: RoomActor) => actor === "host" ? labels.host : `${labels.viewer} ${actor.viewer}`;
  const eventActor = (actor: (typeof state.events)[number]["to"]) => {
    if (!actor) return labels.idle;
    if (actor.role === "host") return labels.host;
    return `${labels.viewer} ${actor.viewer} (${labels.registration} ${actor.generation})`;
  };
  const status = state.cause === "gate-denied" ? labels.denied
    : state.cause === "host-closed" ? labels.closed
    : state.canRecord ? labels.ready : labels.waiting;

  return (
    <section className="room-consent" aria-labelledby={`${id}-title`} lang={language}>
      <h2 id={`${id}-title`}>{labels.title}</h2>
      <p role="status">{status}</p>
      {state.participants.length > 0 && (
        <ul>
          {state.participants.map(({ actor, eligible, consented, claim }) => {
            const name = actorName(actor);
            const action = consented ? labels.revoke : labels.grant;
            return (
              <li key={actor === "host" ? actor : actor.generation}>
                <span>{name} · {eligible ? (consented ? labels.given : labels.pending) : labels.ineligible}</span>
                <button type="button" disabled={!eligible} aria-label={`${name} · ${action}`}
                  onClick={() => room.setConsent(actor, claim, !consented)}>
                  {action}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <section aria-labelledby={`${id}-history`}>
        <h3 id={`${id}-history`}>{labels.history}</h3>
        {state.events.length === 0 ? <p>{labels.empty}</p> : (
          <ol aria-labelledby={`${id}-history`}>
            {state.events.map(({ sequence, at, from, to }) => (
              <li key={sequence}>
                <span>{eventActor(from)} → {eventActor(to)}</span>
                <time dateTime={at}>{timeFormat.format(new Date(at))}</time>
              </li>
            ))}
          </ol>
        )}
      </section>
    </section>
  );
}
