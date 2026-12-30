import assert from "node:assert/strict";
import { test } from "node:test";
import { attachRecoveryTransport } from "../src/lib/recovery-transport.ts";
import { RECOVERY_LIMIT_MS } from "../src/lib/recovery-window.ts";
import type { RecoverySessionState } from "../src/lib/recovery-session.ts";

const approved = {
  target: "device", session: "session", approvalGeneration: 3,
  approved: true, enabled: true, visible: true,
};
const saved = { monitor: "secondary", scale: 1.5, scrollX: 30, scrollY: 80 };

function setup(initialState = approved, fault?: "current" | "capture" | "clear" | "both" | "before" | "after") {
  const initial = new MessageChannel();
  const candidate = new MessageChannel();
  let current = initialState;
  let clears = 0;
  let view: typeof saved | null = saved;
  let opens = 0;
  let verifies = 0;
  let allow = true;
  let duringDraw: (() => void) | undefined;
  let duringLoss: ((stage: "readView" | "clearView") => void) | undefined;
  const owner = {};
  const transport = attachRecoveryTransport({
    owner,
    current: () => {
      if (fault === "current" && current !== initialState) throw new Error("authority lost");
      return current;
    },
    readView: () => {
      duringLoss?.("readView");
      if (fault === "capture" || fault === "both") throw new Error("capture failed");
      return { ...view! };
    },
    clearView: () => {
      duringLoss?.("clearView");
      clears++;
      if (fault === "clear" && clears === 1) throw new Error("clear interrupted");
      view = null;
      if (fault === "both") throw new Error("renderer lost");
    },
    restoreView: restored => {
      if (fault === "before") throw new Error("renderer unavailable");
      duringDraw?.();
      view = restored;
      if (fault === "after") throw new Error("partial draw");
    },
    openReconnect: () => { opens++; return candidate.port1; },
    verifyReconnect: port => {
      verifies++;
      return allow && port === candidate.port1 ? approved : null;
    },
  }, initial.port1);
  return {
    ...transport, owner, initial: initial.port2, candidate: candidate.port2,
    update: (patch: Partial<typeof approved>) => {
      current = { ...approved, ...patch };
      transport.refresh();
    },
    deny: () => { allow = false; },
    onDraw(callback: () => void) { duringDraw = callback; },
    onLoss(callback: typeof duringLoss) { duringLoss = callback; },
    view: () => view, clears: () => clears,
    counts: () => [opens, verifies],
    dispose() { transport.close(); initial.port2.close(); candidate.port1.close(); candidate.port2.close(); },
  };
}

test("initial denial clears a pre-existing screen exactly once, active attachment preserves it",
  { timeout: 3000 }, async t => {
    for (const patch of [{ approved: false }, { enabled: false }, { visible: false }]) {
      const fixture = setup({ ...approved, ...patch });
      t.after(() => fixture.dispose());
      assert.equal(fixture.view(), null);
      assert.equal(fixture.clears(), 1);
      assert.equal(fixture.reconnect(), false);
      await new Promise<void>(resolve => {
        fixture.initial.addEventListener("close", () => resolve(), { once: true });
      });
    }
    const active = setup();
    t.after(() => active.dispose());
    assert.equal(active.clears(), 0);
    assert.deepEqual(active.view(), saved);
  });

function state(fixture: ReturnType<typeof setup>, phase: RecoverySessionState["phase"]) {
  return new Promise<void>(resolve => {
    const unsubscribe = fixture.recovery.subscribe(() => {
      if (fixture.recovery.getSnapshot().phase === phase) {
        unsubscribe();
        resolve();
      }
    });
  });
}

test("owner faults clear pixels and permanently block recovery", { timeout: 3000 }, async t => {
  for (const fault of ["capture", "clear", "both"] as const) {
    const fixture = setup(approved, fault);
    t.after(() => fixture.dispose());
    const blocked = state(fixture, "blocked");
    fixture.initial.postMessage("recovery-disconnect");
    await blocked;
    assert.equal(fixture.view(), null);
    fixture.recovery.requestRestore();
    assert.equal(fixture.reconnect(), false);
    assert.deepEqual(fixture.counts(), [0, 0]);
    fixture.close();
  }
  const direct = setup(approved, "both");
  t.after(() => direct.dispose());
  direct.close();
  assert.equal(direct.view(), null);
  assert.equal(direct.recovery.getSnapshot().phase, "blocked");
});

for (const fault of ["before", "after"] as const) {
  test(`restore failure ${fault} drawing tears down without publishing connected`, { timeout: 3000 }, async t => {
    const fixture = setup(approved, fault);
    t.after(() => fixture.dispose());
    await disconnect(fixture);
    await request(fixture);
    const phases: string[] = [];
    fixture.recovery.subscribe(() => phases.push(fixture.recovery.getSnapshot().phase));
    const closed = new Promise<void>(resolve => {
      fixture.candidate.addEventListener("close", () => resolve(), { once: true });
    });
    fixture.candidate.postMessage("recovery-ready");
    await closed;
    assert.equal(phases.includes("connected"), false);
    assert.equal(fixture.recovery.getSnapshot().phase, "blocked");
    assert.equal(fixture.view(), null);
    assert.equal(fixture.clears(), 2);
    assert.equal(fixture.reconnect(), false);
    fixture.close();
    assert.equal(fixture.clears(), 2);
  });
}

for (const scenario of ["throw", "revoke", "replace", "expire", "success"] as const) {
  test(`refresh inside restore keeps connected private until rendering succeeds: ${scenario}`,
    { timeout: 3000 }, async t => {
      let now = 0;
      t.mock.method(performance, "now", () => now);
      const fixture = setup(approved, scenario === "throw" ? "after" : undefined);
      t.after(() => fixture.dispose());
      await disconnect(fixture);
      await request(fixture);
      const published: Array<typeof saved | null> = [];
      fixture.recovery.subscribe(() => {
        if (fixture.recovery.getSnapshot().phase === "connected") published.push(fixture.view());
      });
      let draws = 0;
      fixture.onDraw(() => {
        draws++;
        if (scenario === "expire") now = RECOVERY_LIMIT_MS;
        if (scenario === "revoke") fixture.update({ approved: false });
        else if (scenario === "replace") fixture.update({ session: "replacement" });
        else fixture.refresh();
      });
      const done = scenario === "success" ? state(fixture, "connected") :
        new Promise<void>(resolve => fixture.candidate.addEventListener("close", () => resolve(), { once: true }));
      fixture.candidate.postMessage("recovery-ready");
      await done;
      assert.equal(draws, 1);
      assert.deepEqual(published, scenario === "success" ? [saved] : []);
      assert.deepEqual(fixture.view(), scenario === "success" ? saved : null);
      assert.equal(fixture.recovery.getSnapshot().phase,
        scenario === "success" ? "connected" : scenario === "revoke" ? "revoked" : "blocked");
      if (scenario === "expire") {
        assert.deepEqual(fixture.recovery.getSnapshot(), { phase: "blocked", reason: "expired" });
      }
    });
}

for (const stage of ["readView", "clearView"] as const) {
  for (const duration of [RECOVERY_LIMIT_MS, RECOVERY_LIMIT_MS + 1]) {
    test(`${stage} consumes ${duration}ms of the original interruption`, { timeout: 3000 }, async t => {
      let now = 123;
      t.mock.method(performance, "now", () => now);
      const fixture = setup();
      t.after(() => fixture.dispose());
      const phases: string[] = [];
      fixture.recovery.subscribe(() => phases.push(fixture.recovery.getSnapshot().phase));
      fixture.onLoss(callback => {
        if (callback !== stage) return;
        now += duration;
        if (duration === RECOVERY_LIMIT_MS) return;
        fixture.recovery.disconnect(saved);
        fixture.refresh();
        fixture.recovery.requestRestore();
      });
      const blocked = state(fixture, "blocked");
      fixture.initial.postMessage("recovery-disconnect");
      await blocked;
      assert.deepEqual(phases, ["blocked"]);
      assert.deepEqual(fixture.recovery.getSnapshot(), { phase: "blocked", reason: "expired" });
      assert.equal(fixture.view(), null);
      fixture.recovery.requestRestore();
      assert.equal(fixture.reconnect(), false);
      assert.deepEqual(fixture.counts(), [0, 0]);
    });
  }
}

test("capture and clear share the remaining time with reconnect", { timeout: 3000 }, async t => {
  let now = 10;
  t.mock.method(performance, "now", () => now);
  const fixture = setup();
  t.after(() => fixture.dispose());
  fixture.onLoss(stage => {
    now += stage === "readView" ? 7000 : 7999;
    fixture.refresh();
  });
  await disconnect(fixture);
  assert.deepEqual(fixture.recovery.getSnapshot(), { phase: "waiting", elapsedMs: 14999 });
  now++;
  fixture.recovery.requestRestore();
  assert.deepEqual(fixture.recovery.getSnapshot(), { phase: "blocked", reason: "expired" });
  assert.equal(fixture.reconnect(), false);
});

async function disconnect(fixture: ReturnType<typeof setup>) {
  const waiting = state(fixture, "waiting");
  fixture.initial.postMessage("recovery-disconnect");
  await waiting;
}

async function request(fixture: ReturnType<typeof setup>) {
  assert.equal(fixture.reconnect(), false);
  assert.deepEqual(fixture.counts(), [0, 0]);
  fixture.recovery.requestRestore();
  const requested = new Promise(resolve => {
    fixture.candidate.onmessage = event => resolve(event.data);
  });
  assert.equal(fixture.reconnect(), true);
  assert.equal(fixture.reconnect(), false);
  assert.equal(await requested, "recovery-request");
}

test("dedicated channel restores only after consent and verification, then detects another loss",
  { timeout: 3000 }, async t => {
    const fixture = setup();
    t.after(() => fixture.dispose());
    assert.equal(fixture.recovery.owner, fixture.owner);
    await disconnect(fixture);
    assert.equal(fixture.view(), null);
    await request(fixture);
    const connected = state(fixture, "connected");
    fixture.candidate.postMessage("recovery-ready");
    await connected;
    assert.deepEqual(fixture.view(), saved);
    assert.deepEqual(fixture.counts(), [1, 1]);
    const interrupted = state(fixture, "waiting");
    fixture.candidate.postMessage("recovery-disconnect");
    await interrupted;
    assert.equal(fixture.view(), null);
  });

for (const scenario of ["denied", "revoked", "replaced", "malformed"] as const) {
  test(`reconnect ${scenario} discards the view and closes the pending channel`,
    { timeout: 3000 }, async t => {
      const fixture = setup();
      t.after(() => fixture.dispose());
      await disconnect(fixture);
      await request(fixture);
      const closed = new Promise<void>(resolve => {
        fixture.candidate.addEventListener("close", () => resolve(), { once: true });
      });
      if (scenario === "denied") fixture.deny();
      if (scenario === "revoked") {
        fixture.update({ approved: false });
        fixture.update({});
      }
      if (scenario === "replaced") fixture.update({ session: "replacement" });
      fixture.candidate.postMessage(scenario === "malformed" ? { type: "recovery-ready" } : "recovery-ready");
      await closed;
      assert.equal(fixture.recovery.getSnapshot().phase, scenario === "revoked" ? "revoked" : "blocked");
      assert.equal(fixture.view(), null);
      assert.deepEqual(fixture.counts(), [1, scenario === "denied" ? 1 : 0]);
      assert.equal(fixture.reconnect(), false);
    });
}

test("attachment failures independently close and clear while preserving the original error", () => {
  for (const stage of ["current", "start"]) {
    const error = new Error(stage);
    let closes = 0, clears = 0;
    const port = {
      addEventListener() {},
      start() { throw error; },
      close() { closes++; throw new Error("close"); },
    } as unknown as MessagePort;
    assert.throws(() => attachRecoveryTransport({
      owner: {},
      current() { if (stage === "current") throw error; return approved; },
      readView() { return assert.fail(); },
      restoreView() { assert.fail(); },
      clearView() { clears++; throw new Error("clear"); },
      openReconnect: () => null, verifyReconnect: () => null,
    }, port), (caught: unknown) => caught === error);
    assert.deepEqual([closes, clears], [1, 2]);
  }
});

test("throwing current tears down both connected and reconnecting channels", { timeout: 3000 }, async t => {
  for (const pending of [false, true]) {
    const fixture = setup(approved, "current");
    t.after(() => fixture.dispose());
    if (pending) {
      await disconnect(fixture);
      await request(fixture);
    }
    const peer = pending ? fixture.candidate : fixture.initial;
    const closed = new Promise<void>(resolve => peer.addEventListener("close", () => resolve(), { once: true }));
    fixture.update({});
    await closed;
    assert.equal(fixture.view(), null);
    assert.equal(fixture.recovery.getSnapshot().phase, "blocked");
    assert.equal(fixture.reconnect(), false);
  }
});

for (const pending of [false, true]) {
  test(`throwing and recursive observers cannot defer automatic expiry (pending=${pending})`,
    { timeout: 3000 }, async t => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      let now = 0;
      t.mock.method(performance, "now", () => now);
      const fixture = setup();
      t.after(() => fixture.dispose());
      const seen: string[] = [];
      fixture.recovery.subscribe(() => { throw new Error("observer"); });
      fixture.recovery.subscribe(() => {
        if (now === 0) {
          now += 4000;
          t.mock.timers.tick(4000);
        }
        fixture.refresh();
      });
      fixture.recovery.subscribe(() => seen.push(fixture.recovery.getSnapshot().phase));
      await disconnect(fixture);
      if (pending) await request(fixture);
      const closed = pending ? new Promise<void>(resolve => {
        fixture.candidate.addEventListener("close", () => resolve(), { once: true });
      }) : undefined;
      now = RECOVERY_LIMIT_MS - 1;
      t.mock.timers.tick(now - 4000);
      assert.equal(fixture.recovery.getSnapshot().phase, pending ? "restoring" : "waiting");
      now++;
      t.mock.timers.tick(1);
      assert.deepEqual(fixture.recovery.getSnapshot(), { phase: "blocked", reason: "expired" });
      await closed;
      assert.equal(seen[0], "waiting");
      assert.equal(seen.at(-1), "blocked");
      assert.equal(fixture.view(), null);
    });
}

test("a restoring observer consuming the remaining deadline prevents success", { timeout: 3000 }, async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const fixture = setup();
  t.after(() => fixture.dispose());
  await disconnect(fixture);
  await request(fixture);
  const seen: string[] = [];
  fixture.recovery.subscribe(() => {
    if (fixture.recovery.getSnapshot().phase === "restoring") {
      now = RECOVERY_LIMIT_MS;
      fixture.refresh();
    }
  });
  fixture.recovery.subscribe(() => seen.push(fixture.recovery.getSnapshot().phase));
  fixture.onDraw(() => { now++; });
  const blocked = state(fixture, "blocked");
  fixture.candidate.postMessage("recovery-ready");
  await blocked;
  assert.deepEqual(seen, ["blocked"]);
  assert.equal(fixture.view(), null);
});

test("timer firing inside a recursive renderer closes the candidate and clears late pixels",
  { timeout: 3000 }, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const fixture = setup();
    t.after(() => fixture.dispose());
    await disconnect(fixture);
    await request(fixture);
    const phases: string[] = [];
    fixture.recovery.subscribe(() => phases.push(fixture.recovery.getSnapshot().phase));
    let duringDraw: RecoverySessionState | undefined;
    fixture.onDraw(() => {
      fixture.refresh();
      now = RECOVERY_LIMIT_MS;
      t.mock.timers.tick(now);
      duringDraw = fixture.recovery.getSnapshot();
      fixture.recovery.disconnect(saved);
      fixture.recovery.requestRestore();
    });
    const closed = new Promise<void>(resolve => {
      fixture.candidate.addEventListener("close", () => resolve(), { once: true });
    });
    fixture.candidate.postMessage("recovery-ready");
    await closed;
    assert.deepEqual(duringDraw, { phase: "blocked", reason: "expired" });
    assert.deepEqual(phases, ["blocked"]);
    assert.equal(fixture.view(), null);
  });
