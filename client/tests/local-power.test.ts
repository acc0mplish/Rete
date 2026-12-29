import assert from "node:assert/strict";
import { test } from "node:test";
import { watchLocalPower, type LocalPowerReading } from "../src/lib/local-power.ts";

class Battery extends EventTarget {
  charging = false;
  level = 0;
  added = new Map<string, EventListenerOrEventListenerObject | null>();
  removed = new Map<string, EventListenerOrEventListenerObject | null>();

  override addEventListener(...args: Parameters<EventTarget["addEventListener"]>) {
    this.added.set(args[0], args[1]);
    super.addEventListener(...args);
  }

  override removeEventListener(...args: Parameters<EventTarget["removeEventListener"]>) {
    this.removed.set(args[0], args[1]);
    super.removeEventListener(...args);
  }
}

test("publishes 0%, reads charging changes, and removes both listeners on stop", async () => {
  const battery = new Battery();
  const readings: (LocalPowerReading | null)[] = [];
  const source = {
    calls: 0,
    async getBattery() {
      this.calls += 1;
      return battery;
    },
  };
  const stop = watchLocalPower(source, (reading) => readings.push(reading));
  await Promise.resolve();
  assert.deepEqual(readings, [{ percent: 0, state: "battery" }]);

  battery.charging = true;
  battery.dispatchEvent(new Event("chargingchange"));
  battery.level = 0.765;
  battery.dispatchEvent(new Event("levelchange"));
  battery.level = 1;
  battery.dispatchEvent(new Event("levelchange"));
  assert.deepEqual(readings, [
    { percent: 0, state: "battery" },
    { percent: 0, state: "charging" },
    { percent: 77, state: "charging" },
    { percent: 100, state: "pluggedIn" },
  ]);
  assert.equal(source.calls, 1);
  assert.deepEqual([...battery.added.keys()], ["chargingchange", "levelchange"]);

  stop();
  assert.deepEqual(battery.removed, battery.added);
  battery.dispatchEvent(new Event("levelchange"));
  assert.equal(readings.length, 4);
});

test("stays hidden if the Battery API is unavailable or fails", async () => {
  const unavailable = () => assert.fail("no reading should be published");
  const stopAbsent = watchLocalPower(undefined, unavailable);
  const stopMissing = watchLocalPower({}, unavailable);
  const stopThrows = watchLocalPower({
    getBattery() { throw new Error("unavailable"); },
  }, unavailable);
  const stopRejects = watchLocalPower({
    getBattery: () => Promise.reject(new Error("denied")),
  }, unavailable);
  await Promise.resolve();
  for (const stop of [stopAbsent, stopMissing, stopThrows, stopRejects]) stop();
});

test("rejects invalid levels and recovers when a valid level arrives", async () => {
  const battery = new Battery();
  battery.level = Number.NaN;
  const readings: (LocalPowerReading | null)[] = [];
  const stop = watchLocalPower({ getBattery: async () => battery }, (reading) => readings.push(reading));
  await Promise.resolve();
  battery.level = 1.1;
  battery.dispatchEvent(new Event("levelchange"));
  battery.level = 0;
  battery.dispatchEvent(new Event("levelchange"));
  assert.deepEqual(readings, [null, null, { percent: 0, state: "battery" }]);
  stop();
});

test("does not attach listeners when the battery resolves after cleanup", async () => {
  const battery = new Battery();
  const pending = Promise.withResolvers<Battery>();
  const stop = watchLocalPower({
    getBattery: () => pending.promise,
  }, () => assert.fail("a stopped subscription should not publish"));
  stop();
  pending.resolve(battery);
  await pending.promise;
  assert.equal(battery.added.size, 0);
});
