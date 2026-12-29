import { useSyncExternalStore } from "react";
import type { RoomTextPeerConnection } from "../lib/room-text-peer.ts";
import { RoomConversation } from "./RoomConversation.tsx";
import "./roomTextPeer.css";

type Props = {
  peer?: RoomTextPeerConnection;
  language: "en" | "ko";
};

const idle = () => () => {};
const absent = () => undefined;

export function RoomTextPeer({ peer, language }: Props) {
  const membership = useSyncExternalStore(peer?.access.subscribe ?? idle, peer?.membership ?? absent);
  return (
    <div className="room-text-peer" lang={language}>
      {peer && membership
        ? <RoomConversation conversation={peer.access} membership={membership} language={language} />
        : <p role="status">{language === "ko" ? "방 대화를 사용할 수 없음" : "Room conversation unavailable"}</p>}
    </div>
  );
}
