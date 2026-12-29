import assert from "node:assert/strict";
import { test } from "node:test";
import { captureHistoryDevice, resolveHistoryDevices } from "../src/lib/history-device.ts";
import { createLocalToolPreferences } from "../src/lib/local-tool-preferences.ts";
import { createBrowserHistory, HISTORY_KEY, refreshHistoryOnStorage } from "../src/lib/session-history-storage.ts";
import { observeSessionHistory, type HistoryPhase } from "../src/lib/session-history.ts";

const device = { server: "relay.invalid", code: "123456", hostKey: "ab".repeat(32) };
const past = { timestamp: 100, type: "terminal", status: "ended", durationSeconds: 1 } as const;

async function windows() {
  const values = new Map<string, string>();
  const events: Pick<StorageEvent, "key" | "newValue">[] = [];
  function area(peer: boolean) {
    function write(key: string, newValue: string | null) {
      if ((values.get(key) ?? null) === newValue) return;
      if (newValue === null) values.delete(key);
      else values.set(key, newValue);
      if (peer) events.push({ key, newValue });
    }
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: write, removeItem: (key: string) => write(key, null),
    };
  }
  const local = area(false);
  const remote = area(true);
  const preferences = createLocalToolPreferences(local, false);
  const peer = createLocalToolPreferences(remote, false);
  assert.ok(peer.set("ui.history", true));
  let queue = Promise.resolve();
  function request(name: string, run: () => void) {
    assert.equal(name, HISTORY_KEY);
    return queue = queue.then(run);
  }
  let now = 1000;
  const clock = () => now;
  const b = createBrowserHistory(() => remote, peer.historyAccessAllowed, () => {},
    () => () => {}, request, clock);
  await b.setEnabled(true);
  const original = b.captureGeneration();
  assert.ok(original);
  await b.append(past, original);
  await b.append({ ...past, timestamp: 200 }, original);
  events.length = 0;

  let session = { ...device, state: "live", mode: "desktop", viewOnlyLocked: false,
    phase: "pending" as HistoryPhase };
  const listeners = new Set<() => void>();
  const watchers = new Set<() => void>();
  let completion: Promise<void> | undefined;
  const recording = observeSessionHistory(
    { get: () => [session], subscribe(sync) { listeners.add(sync); return () => listeners.delete(sync); } },
    current => ({ type: "desktop", phase: current.phase }),
    (_, notify) => { watchers.add(notify); return () => watchers.delete(notify); },
    (entry, generation, binding): void => {
      completion = Promise.resolve(binding).then(bound =>
        a.append(bound ? { ...entry, device: bound } : entry, generation));
    },
    { wall: clock, elapsed: clock },
    (): string | null => a.captureGeneration(),
    current => captureHistoryDevice(current, () => [device]),
  );
  const a = createBrowserHistory(() => local, preferences.historyAccessAllowed, recording,
    () => () => {}, request, clock);
  preferences.subscribe(a.refresh);
  a.refresh();
  session.phase = "active";
  watchers.forEach(notify => notify());
  now += 5000;
  return {
    a, b, peer, original,
    startFresh() {
      completion = undefined;
      session = { ...session, phase: "active" };
      listeners.forEach(sync => sync());
    },
    deliver(delayMs = 0) {
      now += delayMs;
      for (const event of events.splice(0)) {
        if (event.key === "rete.ui.history.v1") preferences.refresh(event);
        refreshHistoryOnStorage(event, recording, a.refresh);
      }
    },
    async finish(delayMs = 3000) {
      now += delayMs;
      session.phase = "ended";
      watchers.forEach(notify => notify());
      await completion;
      return a.getSnapshot().entries;
    },
  };
}

for (const delivery of ["each", "queued", "after completion"]) {
  test(`peer row deletion preserves elapsed time and authenticated binding with events ${delivery}`, async () => {
    const f = await windows();
    await f.b.remove(f.b.getSnapshot().entries[1]);
    if (delivery === "each") f.deliver();
    await f.b.remove(f.b.getSnapshot().entries[0]);
    if (delivery !== "after completion") f.deliver();
    await f.a.append(past, f.original);
    const rows = await f.finish();
    f.deliver();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].durationSeconds, 8);
    assert.deepEqual(await resolveHistoryDevices([rows[0].device], [device], device.server), [device]);
    assert.deepEqual(f.a.getSnapshot().entries, rows);
  });
}

test("serial row deletes preserve active desktop observation", async () => {
  const f = await windows();
  await f.b.remove(f.b.getSnapshot().entries[1]);
  f.deliver();
  await f.a.remove(f.a.getSnapshot().entries[0]);
  assert.equal(f.a.getSnapshot().error, false);
  f.deliver();
  assert.equal(f.a.getSnapshot().error, false);
  await f.a.append(past, f.original);
  const [desktop, ...remaining] = await f.finish();
  assert.equal(desktop.durationSeconds, 8);
  assert.deepEqual(await resolveHistoryDevices([desktop.device], [device], device.server), [device]);
  assert.deepEqual(remaining, []);
  assert.equal(f.a.getSnapshot().error, false);
});

for (const boundary of ["clear", "consent", "tool"]) {
  test(`a queued row deletion cannot bridge peer ${boundary} changes`, async () => {
    const f = await windows();
    await f.b.remove(f.b.getSnapshot().entries[1]);
    if (boundary === "clear") await f.b.clear();
    if (boundary === "consent") {
      await f.b.setEnabled(false);
      await f.b.setEnabled(true);
    }
    if (boundary === "tool") {
      assert.ok(f.peer.set("ui.history", false));
      assert.ok(f.peer.set("ui.history", true));
    }
    await f.b.append(past, f.b.captureGeneration()!);
    await f.b.remove(f.b.getSnapshot().entries.at(-1)!);
    f.deliver();
    const [row] = await f.finish();
    assert.equal(row.durationSeconds, 3);
    assert.equal(row.device, undefined);
  });
}

test("a deletion after completion invalidates the pending authenticated append", async () => {
  const f = await windows();
  const finishing = f.finish();
  await f.b.remove(f.b.getSnapshot().entries[1]);
  f.deliver();
  await finishing;
  assert.deepEqual(f.a.getSnapshot().entries, [{ ...past, timestamp: 200 }]);
});

for (const peer of ["remove", "clear"]) {
  for (const local of ["remove", "clear"]) {
    test(`peer ${peer} wins over local ${local} without blocking recording`, async () => {
      const f = await windows();
      const other = { ...past, timestamp: 200 };
      const cleared = peer === "clear";
      await Promise.all([
        cleared ? f.b.clear() : f.b.remove(f.b.getSnapshot().entries[1]),
        local === "clear" ? f.a.clear() : f.a.remove(f.a.getSnapshot().entries[cleared ? 1 : 0]),
      ]);
      const remaining = cleared ? [] : [other];
      const conflict = { enabled: true, error: false, deleteConflict: true, entries: remaining };
      assert.deepEqual(f.a.getSnapshot(), conflict);
      f.deliver(1000);
      assert.deepEqual(f.a.getSnapshot(), conflict);
      await f.a.append(past, f.original);
      const [desktop, ...rest] = await f.finish(2000);
      assert.deepEqual(rest, remaining);
      assert.deepEqual([desktop.type, desktop.status], ["desktop", "ended"]);
      assert.equal(desktop.durationSeconds, cleared ? 3 : 8);
      if (cleared) assert.equal(desktop.device, undefined);
      else assert.deepEqual(await resolveHistoryDevices([desktop.device], [device], device.server), [device]);
      f.startFresh();
      const [fresh] = await f.finish();
      f.b.refresh();
      assert.deepEqual(f.b.getSnapshot().entries, [fresh, desktop, ...remaining]);
      assert.equal(fresh.durationSeconds, 3);
      assert.deepEqual(await resolveHistoryDevices([fresh.device], [device], device.server), [device]);
      assert.deepEqual(f.a.getSnapshot(), { ...conflict, entries: [fresh, desktop, ...remaining] });
      let opens = 0;
      await f.a.useEntry(fresh, () => { opens++; });
      assert.equal(opens, 1);
      await f.b.remove(f.b.getSnapshot().entries[1]);
      await f.a.useEntry(fresh, () => { opens++; });
      assert.equal(opens, 1);
      f.startFresh();
      await f.b.setEnabled(false);
      f.deliver();
      assert.deepEqual(await f.finish(), []);
      assert.deepEqual(f.a.getSnapshot(), { enabled: false, error: false, entries: [] });
    });
  }
}
