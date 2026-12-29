import { createSocket } from "node:dgram";
import { performance } from "node:perf_hooks";

const host = "127.0.0.1";
const packets = 8;
const packetBytes = 1024;
const deadlineMs = 500;

function close(socket) {
  return new Promise((resolve, reject) => {
    try {
      socket.close(resolve);
    } catch (error) {
      if (error.code === "ERR_SOCKET_DGRAM_NOT_RUNNING") resolve();
      else reject(new Error("Loopback socket cleanup failed"));
    }
  });
}

function emptyAttempt(failureStage) {
  return { failureStage, connectMs: null, roundTripMs: null, bytesPerSecond: null };
}

async function attempt(peer) {
  const socket = createSocket("udp4");
  try {
    return await new Promise((resolve) => {
      const started = performance.now();
      let stage = "bind";
      let received = 0;
      let firstReply;
      const payload = Buffer.alloc(packetBytes);
      const timer = setTimeout(() => finish(emptyAttempt(stage)), deadlineMs);

      function finish(result) {
        clearTimeout(timer);
        resolve(result);
      }

      function send() {
        payload.writeUInt32BE(received);
        socket.send(payload, (error) => {
          if (error) finish(emptyAttempt(stage));
        });
      }

      socket.on("error", () => finish(emptyAttempt(stage)));
      socket.on("message", (message) => {
        if (message.length !== packetBytes || message.readUInt32BE() !== received) return;
        const now = performance.now();
        received += 1;
        if (received === 1) {
          firstReply = now;
          stage = "transfer";
        }
        if (received < packets) {
          send();
          return;
        }
        const transferMs = Math.max(now - firstReply, 0.001);
        finish({
          failureStage: null,
          connectMs: firstReply - started,
          roundTripMs: transferMs / (packets - 1),
          bytesPerSecond: ((packets - 1) * packetBytes * 1000) / transferMs,
        });
      });

      socket.bind(0, host, () => {
        stage = "connect";
        socket.connect(peer.address().port, host, () => {
          stage = "response";
          send();
        });
      });
    });
  } finally {
    await close(socket);
  }
}

async function measurePath(dropReconnectReply) {
  const peer = createSocket("udp4");
  let peerFailed = false;
  peer.on("error", () => { peerFailed = true; });
  try {
    const bound = await new Promise((resolve) => {
      const timer = setTimeout(() => finish(false), deadlineMs);
      function finish(result) {
        clearTimeout(timer);
        peer.off("error", onError);
        resolve(result);
      }
      function onError() {
        finish(false);
      }
      peer.once("error", onError);
      peer.bind(0, host, () => finish(true));
    });
    if (!bound) {
      return { initial: emptyAttempt("bind"), reconnect: emptyAttempt("bind") };
    }

    let dropReply = false;
    peer.on("message", (message, sender) => {
      if (!dropReply && sender.address === host && message.length === packetBytes) {
        peer.send(message, sender.port, host, (error) => { if (error) peerFailed = true; });
      }
    });
    const initial = await attempt(peer);
    dropReply = dropReconnectReply;
    const reconnect = await attempt(peer);
    return peerFailed
      ? { initial: emptyAttempt("fixture"), reconnect: emptyAttempt("fixture") }
      : { initial, reconnect };
  } finally {
    await close(peer);
  }
}

export async function measureConnectionReadiness(scenario = "baseline") {
  if (scenario !== "baseline" && scenario !== "relay-reconnect-loss") {
    throw new RangeError("Unsupported loopback scenario");
  }
  return {
    source: "synthetic-loopback",
    scenario,
    webLogin: "unknown",
    relayAddress: "unknown",
    relayUdp: await measurePath(scenario === "relay-reconnect-loss"),
    direct: await measurePath(false),
  };
}
