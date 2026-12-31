// Loaded only in the real console worker before it opens its socket.
const wire = new BroadcastChannel("web-capability-wire");
const server = "relay.fixture.invalid";
const windowItem = { id: 17, title: "Synthetic document", width: 320, height: 200 };
const applications = (state, windows = []) => ({ type: "applications", state, windows, firstSeq: 0 });
const stats = (state, direct) => ({
  type: "stats", fps: 0, kbps: 0, rttMs: null, jitterMs: null, stallPct: 0,
  width: 0, height: 0, frames: 0, direct,
  route: { policy: "preferDirect", state, round: 0, localObserved: null,
    peerObserved: null, family: null, relayMs: null, directMs: null },
});
const desktopEvents = {
  micUnsupported: { type: "mic", state: "unsupported", detail: null },
  micReady: { type: "mic", state: "ready", detail: null },
  cameraAvailable: { type: "camera", generation: 0, state: "available" },
  gamepadUnsupported: { type: "gamepad", state: "unsupported", detail: null },
  gamepadReady: { type: "gamepad", state: "ready", detail: null },
  routeUnavailable: stats("unavailable", false),
  routeDirect: stats("direct", true),
  routeLost: stats("lost", false),
};
const cameraEvents = {
  cameraStale: [1, "streaming"], cameraReady: [0, "ready"], cameraStreaming: [0, "streaming"],
};
const hello = {
  type: "hello", hostname: "Synthetic host", os: "Synthetic", platform: "windows", version: "0",
  displays: [{ index: 0, name: "Synthetic display", x: 0, y: 0, width: 640, height: 480, primary: true }],
  current: 0, shown: [0], maxStreams: 1, codecs: ["h264"], touch: false, actions: [],
};

class FixtureSocket {
  static OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  channels = new Map();
  appAttempts = 0;

  constructor(url) {
    if (url !== "wss://web-capability.fixture.invalid/ws") {
      wire.postMessage({ error: "Unexpected socket destination" });
      throw new Error("Unexpected socket destination");
    }
    wire.onmessage = ({ data }) => {
      if (Object.hasOwn(desktopEvents, data)) this.event(1, desktopEvents[data]);
      else if (Object.hasOwn(cameraEvents, data) && this.cameraGeneration) {
        const [offset, state] = cameraEvents[data];
        this.event(1, { type: "camera", generation: this.cameraGeneration + offset, state });
      }
      else wire.postMessage({ error: "Unknown fixture event" });
      wire.postMessage({ delivered: data });
    };
    queueMicrotask(() => this.onopen());
  }

  close() {
    this.readyState = 3;
    wire.onmessage = null;
    this.onclose?.();
  }

  receive(message) {
    this.onmessage({ data: JSON.stringify(message) });
  }

  event(sid, event) {
    this.receive({ type: "event", ch: this.channels.get(sid), event });
  }

  send(data) {
    if (typeof data !== "string") {
      wire.postMessage({ error: "Unexpected binary payload" });
      return;
    }
    const request = JSON.parse(data);
    const { cmd, id, ch, sid, application } = request;
    if (cmd !== "ping") wire.postMessage({ request });
    const reply = (ok) => {
      if (id !== undefined) this.receive({ type: "reply", id, ok });
    };
    if (cmd === "connect") {
      if (request.clipboard || request.audio) {
        wire.postMessage({ error: "Unexpected clipboard or audio negotiation" });
        return;
      }
      if (application && ++this.appAttempts === 1) {
        this.receive({ type: "reply", id, err: { kind: "applicationUnavailable" } });
        return;
      }
      const next = application ? 2 : 1;
      this.channels.set(next, ch);
      reply({ sid: next, resume: null, hostKey: null, safety: null, hostName: hello.hostname, hostOs: hello.os });
      this.event(next, hello);
      for (const module of ["media.mic", "media.camera", "input.gamepad"]) {
        this.event(next, { type: "peripheral", module, approval: "approved", occupancy: "free", revoked: false });
      }
      if (application) this.event(next, applications("choose", [windowItem]));
      return;
    }
    if (cmd.startsWith("clipboard")) wire.postMessage({ error: "Unexpected clipboard command" });
    reply(cmd === "appInfo" ? { server } : undefined);
    if (cmd === "camera" && request.generation > 0) {
      this.cameraGeneration = request.generation;
    }
    if (cmd === "application" && request.window === null) {
      this.event(sid, applications("locked", [windowItem]));
    }
    if (cmd === "application" && request.window === windowItem.id) {
      this.event(sid, applications("failed", [windowItem]));
    }
  }
}

globalThis.WebSocket = FixtureSocket;
