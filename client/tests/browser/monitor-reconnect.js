import { RemoteSession } from "../../src/lib/session.ts";
import { monitorLayoutKey, readMonitorLayout } from "../../src/lib/monitor-layout.ts";

const server = "monitor-reconnect.invalid";
const code = "326002";
const key = monitorLayoutKey(server, code);
const landscape = { name: "landscape", primary: true, x: 0, y: 0, width: 1920, height: 1080 };
const portrait = { name: "portrait", primary: false, x: 1920, y: 0, width: 1080, height: 1920 };
const settings = { codec: "h264", fps: 30, bitrateKbps: 2000, maxShort: 0, adaptive: false };
let active;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function readSavedLayout() {
  const layout = readMonitorLayout(localStorage, key);
  assert(layout?.selected === landscape.name && layout.all && layout.windows.length === 1,
    "Expected saved selection and one detached monitor");
  assert(layout.windows[0].display === portrait.name && layout.windows[0].placement,
    "Expected saved portrait placement");
  assert(readMonitorLayout(localStorage, monitorLayoutKey("other.invalid", code)) === null,
    "Monitor layout leaked across servers");
  assert(readMonitorLayout(localStorage, monitorLayoutKey(server, "326003")) === null,
    "Monitor layout leaked across device codes");
  return layout;
}

async function createSession(reversed) {
  assert(!active, "Expected one session per page");
  const displays = (reversed ? [portrait, landscape] : [landscape, portrait])
    .map((display, index) => ({ ...display, index }));
  const main = reversed ? 1 : 0;
  const sid = reversed ? 2 : 1;
  const commands = [];
  const canvasStreams = new WeakMap();
  let deliver;
  let disposed = false;
  let lastShown = [main];
  let pendingShown;
  let deliveryScheduled = false;
  const noop = () => {};
  const sameShown = (left, right) => left.length === right.length
    && left.every((display, index) => display === right[index]);
  const scheduleDisplays = (command) => {
    if (disposed || !Array.isArray(command.streams)) return;
    const shown = command.streams.map((stream) => stream?.display);
    if (!shown.every((display) => Number.isInteger(display) && display >= 0 && display < displays.length)) return;
    if (sameShown(shown, pendingShown ?? lastShown)) return;
    pendingShown = shown;
    if (deliveryScheduled) return;
    deliveryScheduled = true;
    setTimeout(() => {
      deliveryScheduled = false;
      const next = pendingShown;
      pendingShown = undefined;
      if (disposed || !deliver || !next) return;
      lastShown = next;
      deliver({ type: "displays", displays, current: main, shown: next });
    }, 0);
  };
  const link = {
    view: () => ({
      id: sid,
      addCanvas(stream, canvas) {
        canvasStreams.set(canvas, stream);
        if (canvas.ownerDocument !== document) canvas.dataset.testid = "remote-canvas";
      },
      setLayout: noop,
      setSync: noop,
      requestKeyframe: noop,
      requestFrameSize: noop,
      dispose: noop,
    }),
    async connect(_code, _options, _view, onEvent) {
      deliver = onEvent;
      return { sid, code, hostName: "Synthetic remote", hostOs: "Fixture", resume: [], hostKey: "", safety: "" };
    },
    async command(command) {
      commands.push(command);
      if (command.cmd === "view" && command.sid === sid) scheduleDisplays(command);
    },
  };
  const style = document.createElement("style");
  style.textContent = `
    .popout, .canvas-host { position: fixed; inset: 0; }
    .canvas-host { display: flex; align-items: center; justify-content: center; overflow: hidden; }
    .remote-screen { position: relative; flex-shrink: 0; touch-action: none; }
    .remote-canvas { position: absolute; display: block; }
  `;
  document.head.append(style);
  const host = document.createElement("div");
  host.className = "canvas-host";
  document.body.append(host);

  const session = new RemoteSession({ server, link }, code, settings);
  const dispose = () => {
    disposed = true;
    deliver = undefined;
    session.dispose();
    host.remove();
    style.remove();
    active = undefined;
  };
  window.addEventListener("pagehide", dispose, { once: true });
  active = { session, commands, displays, sid, canvasStreams };
  await session.start();
  deliver({
    type: "hello", hostname: "Synthetic remote", os: "Fixture", platform: "windows",
    version: "0.0.0", touch: false, actions: [], codecs: ["h264"],
    displays, current: main, shown: [main], maxStreams: 2,
  });
  session.attach(host);
  return active;
}

function openPopup(left, open) {
  const realOpen = window.open;
  let popup;
  // Supply fixture geometry while keeping the actual browser popup and product lifecycle.
  window.open = function (url, target) {
    popup = realOpen.call(this, url, target, `popup,width=390,height=600,left=${left},top=60`);
    return popup;
  };
  try {
    open();
  } finally {
    window.open = realOpen;
  }
  assert(popup && !popup.closed, "Browser did not open a popup");
  return popup;
}

async function waitForPopup(session, popup, display, placement) {
  let previousBounds;
  let stableSince = 0;
  const deadline = performance.now() + 5000;
  while (!popup.closed && performance.now() < deadline) {
    const detached = session.popoutWindows.find((entry) => entry.popout.win === popup);
    const canvas = popup.document.querySelector('[data-testid="remote-canvas"]');
    const bounds = [popup.screenX, popup.screenY, popup.outerWidth, popup.outerHeight];
    const screen = popup.screen;
    const onPortrait = popup.devicePixelRatio === 2 && screen.width < screen.height;
    let placed = true;
    if (placement) {
      const expected = [
        screen.availLeft + placement.offsetX, screen.availTop + placement.offsetY,
        placement.width, placement.height,
      ];
      placed = placement.screen === `web:${screen.availLeft},${screen.availTop}`
        && bounds.every((value, index) => Math.abs(value - expected[index]) <= 16);
    }
    const rect = canvas?.getBoundingClientRect();
    if (detached?.display === display && onPortrait && placed && rect?.width > 0 && rect.height > 0) {
      const signature = [...bounds, rect.left, rect.top, rect.width, rect.height].join(",");
      if (signature !== previousBounds) stableSince = performance.now();
      if (performance.now() - stableSince >= 250) return;
      previousBounds = signature;
    } else {
      previousBounds = undefined;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Portrait popup placement and canvas did not stabilize");
}

export async function save() {
  assert(localStorage.getItem(key) === null, "Expected fresh fixture storage before saving");
  const { session } = await createSession(false);
  session.setAllDisplays(true);
  const popup = openPopup(1980, () => {
    assert(session.popOut(1), "Could not detach the portrait monitor");
  });
  await waitForPopup(session, popup, 1);
  assert(await session.saveMonitorLayout() === "saved", "Could not save monitor layout");
  readSavedLayout();
}

export async function reconnect() {
  const layout = readSavedLayout();
  const { session } = await createSession(true);
  assert(session.hasMonitorLayout && session.allDisplays, "New session did not load saved layout");
  const original = session.restoreMonitorWindow;
  const restored = Promise.withResolvers();
  const deadline = performance.now() + 5000;
  const timeout = setTimeout(() => restored.reject(
    new Error("Reconnect popup did not reach the primary screen at x=80 and DPR 1"),
  ), 5000);
  let popup;
  session.restoreMonitorWindow = async function (...args) {
    try {
      const win = args[1].win;
      const details = await win.getScreenDetails();
      assert(win === popup, "Expected restoration of the reopened popup");
      while (!win.closed && performance.now() < deadline) {
        if (Math.abs(win.screenX - 80) <= 16 && win.devicePixelRatio === 1
          && details.currentScreen.isPrimary) {
          restored.resolve(original.apply(this, args));
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error("Reconnect popup closed or timed out before restoration");
    } catch (error) {
      restored.reject(error);
    }
  };
  try {
    popup = openPopup(80, () => session.restoreMonitorLayout());
    await restored.promise;
  } finally {
    clearTimeout(timeout);
    delete session.restoreMonitorWindow;
  }
  await waitForPopup(session, popup, 0, layout.windows[0].placement);
  assert(!session.monitorLayoutWarning, "Session reported a monitor layout warning");
  popup.addEventListener("pointerdown", (event) => {
    active.click = { popup, canvas: event.target, start: active.commands.length };
  }, { capture: true, once: true });
}

export async function verify() {
  assert(active?.sid === 2, "Expected the reconnected session");
  const { session, commands, displays, sid, canvasStreams, click } = active;
  assert(click && click.canvas === click.popup.document.querySelector('[data-testid="remote-canvas"]'),
    "Expected a click on the restored popup canvas");
  const stream = canvasStreams.get(click.canvas);
  assert(stream === 1, "Expected the clicked canvas on stream 1");
  const target = session.popoutWindows.find(({ popout }) => popout.win === click.popup);
  const view = commands.slice(0, click.start).findLast((command) => command.cmd === "view" && command.sid === sid);
  assert(target?.display === 0 && displays[target.display].name === portrait.name
    && view?.streams[stream]?.display === target.display, "View did not target the restored portrait display");
  assert(session.shown?.[stream] === target.display, "Session did not report the restored portrait display as shown");

  const edges = [];
  for (const command of commands.slice(click.start)) {
    if (command.cmd !== "input") continue;
    assert(command.sid === sid, "Click targeted the wrong session");
    for (const [index, event] of command.events.entries()) {
      if (event.type !== "mouseButton") continue;
      const move = command.events[index - 1];
      assert(event.button === "left" && move?.type === "mouseMove" && move.stream === stream,
        "Expected a left button event on the clicked canvas stream");
      assert(Math.abs(move.x - 0.25) <= 0.01 && Math.abs(move.y - 0.75) <= 0.01,
        `Unexpected normalized click coordinates: (${move.x}, ${move.y})`);
      edges.push({ down: event.down, move });
    }
  }
  assert(edges.length === 2 && edges[0].down === true && edges[1].down === false,
    "Expected one left mouse press followed by release");
  const { move } = edges[0];
  localStorage.removeItem(key);
  return { stream: move.stream, x: move.x, y: move.y };
}
