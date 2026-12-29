import { useSyncExternalStore } from "react";
import { projectRoomPoint } from "../lib/room-cursors.ts";
import type { RoomParticipant, RoomPoint } from "../lib/room-cursors.ts";
import type { RoomMembership } from "../lib/room-gates.ts";
import type { RoomPresenceSnapshot } from "../lib/room-presence.ts";
import "./roomPresence.css";

const copy = {
  en: {
    title: "Room presence", screen: "Synthetic room screen", viewer: "Viewer",
    cursor: "Cursor", annotation: "Annotation", erase: "Erase annotation",
    empty: "No participants", denied: "Room access denied", closed: "Room closed",
  },
  ko: {
    title: "방 참여 현황", screen: "합성 화면", viewer: "시청자",
    cursor: "커서", annotation: "주석", erase: "주석 지우기",
    empty: "참여자 없음", denied: "방 접근이 거부됨", closed: "방이 닫힘",
  },
};

type Props = {
  language: keyof typeof copy;
  subscribe: (listener: () => void) => () => void;
  revision: () => number;
  snapshot: (claim: RoomMembership) => RoomPresenceSnapshot;
  hostSnapshot?: () => RoomPresenceSnapshot;
  width: number;
  height: number;
  zoom: number;
  perspective: RoomMembership | "host";
  onErase?: (id: number) => void;
};

export function RoomPresence(props: Props) {
  const { language, width, height, zoom, perspective, onErase } = props;
  useSyncExternalStore(props.subscribe, props.revision);
  const snapshot = perspective === "host" ? props.hostSnapshot?.() : props.snapshot(perspective);
  const text = copy[language];
  const project = (point: RoomPoint) => projectRoomPoint(point, width, height, zoom);
  return (
    <section className="room-presence" lang={language} aria-label={text.title}>
      <h2>{text.title}</h2>
      {!snapshot || snapshot.cause ? (
        <p role="status">{snapshot?.cause === "host-closed" ? text.closed : text.denied}</p>
      ) : <>
        <svg className="room-presence__screen" role="img" aria-label={text.screen}
          width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
          {snapshot.annotations.map(({ id, author, from, to }) => {
            const start = project(from);
            const end = project(to);
            return <line key={id} className={`room-presence__annotation viewer-${author.viewer}`}
              x1={start.x} y1={start.y} x2={end.x} y2={end.y} vectorEffect="non-scaling-stroke" />;
          })}
          {snapshot.cursors.map(({ author, position }) => {
            const { x, y } = project(position);
            return <circle key={author.generation} className={`room-presence__cursor viewer-${author.viewer}`}
              cx={x} cy={y} r={Math.min(width, height) * 0.018} />;
          })}
        </svg>
        {snapshot.participants.length === 0 ? <p>{text.empty}</p> : (
          <ul>
            {snapshot.participants.map(author => {
              const matches = (other: RoomParticipant) =>
                other.viewer === author.viewer && other.generation === author.generation;
              const cursor = snapshot.cursors.find(item => matches(item.author));
              return (
                <li key={author.generation} className={`viewer-${author.viewer}`}>
                  <strong>{text.viewer} {author.viewer}</strong>
                  {cursor && <span className="room-presence__cursor-label">
                    {text.cursor} {Math.round(cursor.position.x * 100)}%, {Math.round(cursor.position.y * 100)}%
                  </span>}
                  {snapshot.annotations.filter(item => matches(item.author)).map(({ id }) => (
                    <div key={id} className="room-presence__entry">
                      <span>{text.annotation} {id}</span>
                      {onErase && (perspective === "host" || matches(perspective)) && (
                        <button type="button" aria-label={`${text.erase} ${id}`} onClick={() => onErase(id)}>
                          {text.erase}
                        </button>
                      )}
                    </div>
                  ))}
                </li>
              );
            })}
          </ul>
        )}
      </>}
    </section>
  );
}
