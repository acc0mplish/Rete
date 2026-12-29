import { useLayoutEffect, useRef, useState } from "react";
import { readDisplayMessage } from "../lib/room-display-channel.ts";
import type { RoomDisplayRequest } from "../lib/room-display-channel.ts";
import type { RoomFrame } from "../lib/room-fanout.ts";
import type { RoomMembership } from "../lib/room-gates.ts";
import type { RoomCloseCause } from "../lib/room-reader.ts";
import "./roomDisplay.css";

const reasons: Record<RoomCloseCause, string> = {
  revoked: "Viewing revoked",
  disconnected: "Viewer disconnected",
  replaced: "Viewer replaced",
  "host-closed": "Host closed the room",
  "gate-denied": "Viewing gate denied",
};

export function RoomDisplay({ membership, port }: { membership: RoomMembership; port: MessagePort }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [sequence, setSequence] = useState(0);
  const [paused, setPaused] = useState(false);
  const [reason, setReason] = useState<RoomCloseCause>();
  const control = useRef({ paused: false, read: () => {}, disconnect: () => {} });

  const { viewer, generation, scope } = membership;
  const retiring = useRef<{ port: MessagePort; membership: RoomMembership; close: () => void } | null>(null);

  useLayoutEffect(() => {
    const membership = { viewer, generation, scope };
    const previous = retiring.current;
    retiring.current = null;
    const replay = previous?.port === port && previous.membership.viewer === viewer &&
      previous.membership.generation === generation && previous.membership.scope === scope;
    if (previous && !replay) previous.close();
    const context = canvas.current?.getContext("2d");
    if (!context) return;
    context.clearRect(0, 0, 192, 128);
    control.current.paused = false;
    setSequence(0);
    setPaused(false);
    if (previous?.port === port && !replay) {
      setReason("disconnected");
      return;
    }
    setReason(undefined);
    let buffered: RoomFrame | undefined;
    let lastReceived = 0;
    let pending = false;
    let ended = false;
    const send = (request: RoomDisplayRequest) => port.postMessage(request);

    function end(cause: RoomCloseCause) {
      if (ended) return;
      ended = true;
      buffered = undefined;
      context?.clearRect(0, 0, 192, 128);
      setSequence(0);
      setReason(cause);
      port.close();
    }

    function read() {
      if (ended || pending || control.current.paused) return;
      if (buffered) {
        const { column, row, sequence: next } = buffered;
        buffered = undefined;
        context!.fillStyle = "#15233c";
        context!.fillRect(0, 0, 192, 128);
        context!.fillStyle = "#63e6be";
        context!.fillRect(column * 32, row * 32, 32, 32);
        setSequence(next);
      }
      pending = true;
      send({ kind: "read", membership, after: lastReceived });
    }

    function disconnect() {
      if (!ended) send({ kind: "disconnect", membership });
    }

    control.current.read = read;
    control.current.disconnect = disconnect;
    port.onmessage = event => {
      if (ended) return;
      const message = readDisplayMessage(event.data, membership, lastReceived);
      if (message?.kind === "end") end(message.reason);
      if (message?.kind !== "frame" || !pending) return;
      pending = false;
      buffered = message.frame;
      lastReceived = message.frame.sequence;
      read();
    };
    const transportClosed = () => end("disconnected");
    port.addEventListener("close", transportClosed);
    port.onmessageerror = transportClosed;
    window.addEventListener("pagehide", disconnect);
    // StrictMode replays setup synchronously before the first port request.
    queueMicrotask(read);
    return () => {
      window.removeEventListener("pagehide", disconnect);
      const notify = !ended;
      ended = true;
      context.clearRect(0, 0, 192, 128);
      buffered = undefined;
      port.onmessage = port.onmessageerror = null;
      port.removeEventListener("close", transportClosed);
      const lease = { port, membership, close() {
        if (notify) send({ kind: "disconnect", membership });
        port.close();
      } };
      retiring.current = lease;
      queueMicrotask(() => {
        if (retiring.current !== lease) return;
        retiring.current = null;
        lease.close();
      });
    };
  }, [viewer, generation, scope, port]);

  function togglePause() {
    control.current.paused = !paused;
    setPaused(!paused);
    control.current.read();
  }

  return <section className="room-display" aria-label={`Viewer ${membership.viewer}`}>
    <canvas ref={canvas} width={192} height={128} role="img"
      aria-label={sequence ? `Generated frame ${sequence}` : "No frame"} hidden={!!reason} />
    <p role="status">{reason ? reasons[reason] : sequence ? `Generated frame ${sequence}` : "No frame"}</p>
    {!reason && <>
      <button type="button" onClick={togglePause}>{paused ? "Resume reading" : "Pause reading"}</button>
      <button type="button" onClick={() => control.current.disconnect()}>Disconnect</button>
    </>}
  </section>;
}
