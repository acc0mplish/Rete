import { useId, useLayoutEffect, useState } from "react";
import type { RoomDelivery } from "../lib/room-fanout.ts";
import { roomGatesAllow } from "../lib/room-gates.ts";
import type { RoomGates } from "../lib/room-gates.ts";
import { openLocalGuestRoom, ROOM_GUEST_SOURCE } from "../lib/room-guest.ts";
import type { RoomReader } from "../lib/room-reader.ts";
import "./roomGuest.css";

const copy = {
  en: {
    title: "Web guest", limits: "Web viewing only. Input, terminal participation and device access unavailable.",
    open: "Opt in to the fixture room", issue: "Issue one-time invitation", join: "Join as web guest",
    frame: "Generated frame", publish: "Generate frame", leave: "Leave room", revoke: "Revoke invitation or access",
    close: "Close room", initial: "Room unavailable", ready: "Room open", invited: "Invitation ready",
    joined: "Viewing only", rejected: "Invitation unavailable", left: "Guest left", revoked: "Access revoked",
    closed: "Room closed",
  },
  ko: {
    title: "웹 게스트", limits: "웹에서 보기만 가능. 입력, 터미널 참여, 장치 접근 불가.",
    open: "합성 룸 열기에 동의", issue: "일회용 초대 발급", join: "웹 게스트로 참여",
    frame: "합성 프레임", publish: "프레임 생성", leave: "룸 나가기", revoke: "초대 또는 접근 회수",
    close: "룸 닫기", initial: "룸 사용 불가", ready: "룸 열림", invited: "초대 준비됨",
    joined: "보기 전용", rejected: "초대 사용 불가", left: "게스트 나감", revoked: "접근 회수됨",
    closed: "룸 닫힘",
  },
} as const;

type GuestRoom = NonNullable<ReturnType<typeof openLocalGuestRoom>>;
type Invitation = NonNullable<ReturnType<GuestRoom["issue"]>>;
type Status = "initial" | "ready" | "invited" | "joined" | "rejected" | "left" | "revoked" | "closed";

export function RoomGuest(props: { source: string; gates: RoomGates; language: keyof typeof copy }) {
  const labels = copy[props.language];
  const title = useId();
  const [room, setRoom] = useState<GuestRoom>();
  const [invitation, setInvitation] = useState<Invitation>();
  const [claim, setClaim] = useState<Invitation["claim"]>();
  const [reader, setReader] = useState<RoomReader>();
  const [delivery, setDelivery] = useState<RoomDelivery>();
  const [status, setStatus] = useState<Status>("initial");

  const allowed = props.source === ROOM_GUEST_SOURCE && roomGatesAllow(props.gates);
  useLayoutEffect(() => {
    if (allowed || !room) return;
    room.updateGates({ ...props.gates, enabled: false });
    setRoom(undefined);
    setInvitation(undefined);
    setClaim(undefined);
    setReader(undefined);
    setDelivery(undefined);
    setStatus("closed");
  }, [allowed, props.gates, room]);

  function clear(next: Status) {
    setInvitation(undefined);
    setClaim(undefined);
    setReader(undefined);
    setDelivery(undefined);
    setStatus(next);
  }

  function open() {
    const next = openLocalGuestRoom(props.source, true, props.gates);
    setRoom(next);
    if (next) setStatus("ready");
  }

  function join() {
    if (!room || !invitation) return;
    const next = room.join(room.guest, invitation.claim, invitation.credential);
    if (!next) {
      clear("rejected");
      return;
    }
    setInvitation(undefined);
    setReader(next);
    setStatus("joined");
  }

  const frame = allowed && reader && delivery && reader.isCurrent(delivery) ? delivery.frame : undefined;
  return (
    <section className="room-guest" lang={props.language} aria-labelledby={title}>
      <h2 id={title}>{labels.title}</h2>
      <p>{labels.limits}</p>
      <p role="status">{labels[status]}</p>
      {allowed && !room && status === "initial" && <button onClick={open}>{labels.open}</button>}
      {allowed && room && <>
        {!reader && <button onClick={() => {
          const next = room.issue(room.operator, room.guest, room.room);
          if (!next) return;
          setInvitation(next);
          setClaim(next.claim);
          setStatus("invited");
        }}>{labels.issue}</button>}
        {invitation && !reader && <button onClick={join}>{labels.join}</button>}
        {claim && <button onClick={() => {
          if (room.revoke(room.operator, claim)) clear("revoked");
        }}>{labels.revoke}</button>}
        {reader && <>
          <button onClick={() => {
            if (room.publish()) setDelivery(reader.read(reader.membership));
          }}>{labels.publish}</button>
          <button onClick={() => {
            if (room.leave(room.guest, reader)) clear("left");
          }}>{labels.leave}</button>
        </>}
        <button onClick={() => {
          room.close();
          setRoom(undefined);
          clear("closed");
        }}>{labels.close}</button>
      </>}
      {frame && <svg role="img" aria-label={`${labels.frame} ${frame.sequence}`} viewBox="0 0 6 4">
        <rect x={frame.column} y={frame.row} width="1" height="1" />
      </svg>}
    </section>
  );
}
