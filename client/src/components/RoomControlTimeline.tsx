import { roomTimelineLabels } from "../lib/room-events.ts";
import type { RoomTimelineEvent } from "../lib/room-events.ts";
import "./roomControlTimeline.css";

type Props = {
  language: "ko" | "en";
  events: readonly RoomTimelineEvent[];
};

export function RoomControlTimeline({ language, events }: Props) {
  const text = roomTimelineLabels(language);
  return (
    <section className="room-control-timeline" lang={language} aria-label={text.title}>
      <h2>{text.title}</h2>
      {events.length === 0 ? <p role="status">{text.empty}</p> : (
        <ol>
          {events.map(event => (
            <li key={event.sequence} value={event.sequence}>
              <strong>{text[event.result]}</strong> <small>{text.time(event.at)}</small>
              {event.kind === "transition" ? (
                <div>{text.from} {text.actor(event.from)} · {text.to} {text.actor(event.to)}</div>
              ) : <div>{text.actor(event.actor)}</div>}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
