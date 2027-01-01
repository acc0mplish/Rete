import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createRemotePowerProvider } from "../../src/lib/remote-power-provider.ts";
import { composeSessionServices } from "../../src/lib/session-services.ts";
import { createSessionFileDropBinding } from "../../src/lib/session-file-drop-provider.ts";
import { createSessionWatermarkProvider } from "../../src/lib/session-watermark-provider.ts";
import { createHostCaptureServices } from "../../src/lib/session-capture-approval.ts";

type Harness = () => { sandbox: any; create(mode: string, target: any): any };
type FakePopout = (width: number, height: number) => any;
const firstSeq = 4;
const first = { id: 12, title: "Editor", width: 1000, height: 800 };
const second = { ...first, id: 13 };
const frame = { resizable: true, maximized: false, captionHeight: 30, drag: [[50, 700]] };

export function registerApplicationOwnerSessionTests(harness: Harness, fakePopout: FakePopout) {
  function setup(mode = "application") {
    const { sandbox, create } = harness();
    const messages: any[] = [];
    const commands: any[] = [];
    const source = readFileSync(new URL("../../src/lib/console.ts", import.meta.url), "utf8")
      .replace(/^import[\s\S]*?from "[^"]+";\r?\n/gm, "").replace(/\bexport\s+/g, "")
      .replace(/import\.meta\.env\.DEV/g, "false").replace(/import\.meta\.env\.RETE_REGION_CAPTURE_INCLUDED/g, "false")
      .replace(/import\.meta\.env\.VITE_RETE_SCREEN_OCR/g, "false").replace(/import\.meta\.env\.VITE_RETE_LOCAL_PRINT/g, "false");
    const Link = runInNewContext(stripTypeScriptTypes(source) + "\nConsoleLink", {
      createRemotePowerProvider,
      composeSessionServices,
      createSessionFileDropBinding,
      createSessionWatermarkProvider,
      createHostCaptureServices,
    });
    const media = Object.assign(Object.create(Link.prototype), {
      views: new Map(), nextView: 1, primarySizeRevision: new Map(),
      post: (message: unknown) => messages.push(message),
    });
    const canvas = (element: any) => Object.assign(element, { transferControlToOffscreen: () => ({}) });
    const link = {
      view(element: any, callbacks: any) {
        const view = media.view(canvas(element), callbacks);
        const addCanvas = view.addCanvas;
        view.addCanvas = (stream: number, element: any, seq: number) => addCanvas(stream, canvas(element), seq);
        return view;
      },
      command: async (command: unknown) => { commands.push(JSON.parse(JSON.stringify(command))); },
    };
    const s = create(mode, { server: "local", link });
    Object.assign(s, { sid: 7, state: "live" });
    const report = (state: string, windows: object[] = [], seq = firstSeq) =>
      s.onEvent({ type: "applications", state, windows, firstSeq: seq });
    const select = (window = first, separate = false) => {
      report("choose", [window]);
      s.selectApplication(window.id, separate);
      report("active", [window]);
    };
    const revision = () => messages.filter((message) => message.t === "frameSize").at(-1)?.revision;
    const deliver = (rev = revision(), seq = firstSeq, stream = 0) =>
      media.onWorker({ t: "size", id: s.view.id, stream, w: 1000, h: 800, firstSeq: seq, revision: rev });
    const open = () => {
      const popout = fakePopout(1000, 800);
      Object.assign(popout, { win: { closed: false }, label: "reused" });
      popout.screen.appendChild = () => {};
      sandbox.Popout = { open: () => popout };
      return popout;
    };
    const input = () => commands.filter((command) => command.cmd === "input").flatMap((command) => command.events);
    const sizes = () => commands.filter((command) => command.cmd === "application" && command.size);
    return { s, sandbox, commands, report, select, revision, deliver, open, input, sizes };
  }

  test("RemoteSession rejects retired input and decoder callbacks across same-title selections", async () => {
    const h = setup();
    h.select();
    const oldRevision = h.revision();
    assert.ok(oldRevision > 0);
    h.s.input.sendText("waiting");
    h.deliver(oldRevision, firstSeq - 1);
    h.deliver(oldRevision, firstSeq, 1);
    assert.equal(h.s.appInteractive, false);
    h.deliver();
    assert.equal(h.s.appInteractive, true);
    const retired = h.s.input;
    retired.sendText("first");
    await Promise.resolve();
    assert.deepEqual(h.input(), [{ type: "text", text: "first" }]);
    retired.sendText("queued");
    h.report("locked");
    h.select(second);
    h.report("active", [first]);
    assert.equal(h.s.appWindow.id, second.id);
    assert.ok(h.revision() > oldRevision);
    h.deliver(oldRevision);
    assert.equal(h.s.appInteractive, false);
    h.s.input.sendText("before frame");
    h.deliver();
    retired.sendText("late");
    retired.releaseAll();
    h.s.input.sendText("second");
    await Promise.resolve();
    assert.deepEqual(h.input(), [{ type: "text", text: "first" }, { type: "text", text: "second" }]);
    assert.ok(h.commands.some((command) => command.cmd === "application" && command.window === second.id));
  });

  test("RemoteSession revokes popout callbacks on dock and same-ID reselection", async () => {
    const h = setup();
    const actions: unknown[] = [];
    h.sandbox.api.popouts = { app: async (_label: string, action: unknown) => { actions.push(action); } };
    const p = h.open();
    h.select({ ...first, frame }, true);
    p.onReady();
    h.deliver();
    const detached = h.s.popouts.get("app:12");
    const oldRevision = h.revision();
    const { onResize, onVisibilityChange, onFocus } = p;
    detached.input.sendText("queued popout");
    h.s.dockDisplay(0);
    assert.equal(p.closed, true);
    assert.deepEqual(h.input(), [{ type: "releaseAll" }]);
    const q = h.open();
    assert.equal(h.s.popOut(0), true);
    q.onReady();
    const mounted = h.s.popouts.get("app:12");
    h.deliver(oldRevision);
    assert.equal(h.s.appInteractive, false);
    assert.equal(mounted.app.resizeRemote([900, 650]), false);
    h.deliver();
    h.report("inactive", [{ ...first, frame }]);
    const count = h.commands.length;
    onResize();
    onVisibilityChange();
    onFocus();
    detached.input.releaseAll();
    detached.input.sendText("late popout");
    detached.app.start();
    assert.equal(detached.app.resizeRemote([900, 650]), false);
    await Promise.resolve();
    assert.equal(h.commands.length, count);
    assert.deepEqual(actions, []);
    assert.equal(mounted.app.resizeRemote([900, 650]), true);
    assert.deepEqual(h.sizes().at(-1), { cmd: "application", sid: 7, window: first.id, size: [900, 650] });
    h.report("minimized", [{ ...first, frame }]);
    assert.equal(h.s.appInteractive, false);
    q.hide(true);
    q.hide(false);
    assert.deepEqual(h.commands.at(-1), { cmd: "application", sid: 7, window: first.id });
    h.report("active", [{ ...first, frame }]);
    assert.equal(h.s.appInteractive, true);
    h.s.listApplications();
    h.select({ ...first, frame });
    assert.equal(mounted.app.resizeRemote([900, 650]), false);
    assert.equal(h.s.appInteractive, false);
    h.deliver();
    mounted.input.sendText("previous owner");
    h.s.input.sendText("reselected");
    await Promise.resolve();
    assert.deepEqual(h.input().filter((event) => event.type === "text"), [{ type: "text", text: "reselected" }]);
  });

  test("RemoteSession skips a retired asynchronous popout bind and preserves desktop release", async () => {
    const h = setup();
    const WindowClass = h.s.appWindowClass;
    const p = h.open();
    let resolve!: (entry: object) => void;
    h.s.appWindowClass = undefined;
    h.sandbox.api.popouts = { app: async () => assert.fail("retired popout issued a local action") };
    h.s.appRemote = () => new Promise((done) => { resolve = done; });
    h.select(first, true);
    const ready = p.onReady;
    ready();
    const retired = h.s.popouts.get("app:12");
    h.report("closed");
    h.select(first);
    resolve({ ApplicationWindow: WindowClass });
    await Promise.resolve();
    ready();
    assert.equal(p.closed, true);
    assert.equal(retired.app, undefined);
    assert.equal(h.s.popouts.size, 0);

    const desktop = setup("desktop");
    desktop.s.input.sendText("desktop");
    desktop.s.input.releaseAll();
    await Promise.resolve();
    assert.deepEqual(desktop.input(), [{ type: "text", text: "desktop" }, { type: "releaseAll" }]);
    assert.equal(desktop.revision(), undefined);
  });
}
