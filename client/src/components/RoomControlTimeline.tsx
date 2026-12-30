import { roomTimelineLabels } from "../lib/room-events.ts";
import type { RoomHostHistoryEvent, RoomTimelineEvent } from "../lib/room-events.ts";
import "./roomControlTimeline.css";

type Props = {
  language: "ko" | "en";
} & (
  { audience?: "membership"; events: readonly RoomTimelineEvent[] } |
  { audience: "host"; events: readonly RoomHostHistoryEvent[] }
);

export function RoomControlTimeline({ language, events, audience }: Props) {
  const text = roomTimelineLabels(language);
  const title = audience === "host" ? text.hostTitle : text.title;
  const empty = audience === "host" ? text.hostEmpty : text.empty;
  return (
    <section className="room-control-timeline" lang={language} aria-label={title}>
      <h2>{title}</h2>
      {events.length === 0 ? <p role="status">{empty}</p> : (
        <ol>
          {events.map(event => (
            <li key={event.sequence} value={event.sequence}>
              <strong>{event.kind === "leave" && event.result === "departed" ? text.left :
                event.kind === "leave" && event.result === "revoked" ? text.removed : text[event.result]}</strong> <small>{text.time(event.at)}</small>
              {event.kind === "end" && <div>{text.ended}</div>}
              {event.kind === "transition" ? (
                <div>{text.from} {text.actor(event.from)} · {text.to} {text.actor(event.to)}</div>
              ) : "actor" in event && <div>{text.actor(event.actor)}</div>}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
