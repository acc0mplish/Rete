type Battery = Pick<EventTarget, "addEventListener" | "removeEventListener"> & {
  readonly charging: boolean;
  readonly level: number;
};

export type BatterySource = {
  getBattery?: () => Promise<Battery>;
};

export type LocalPowerReading = {
  percent: number;
  state: "battery" | "charging" | "pluggedIn";
};

const batteryEvents = ["chargingchange", "levelchange"] as const;

export function watchLocalPower(
  source: BatterySource | undefined,
  onReading: (reading: LocalPowerReading | null) => void,
): () => void {
  let stopped = false;
  let battery: Battery | undefined;

  function publish() {
    if (stopped || !battery) return;
    const { charging, level } = battery;
    if (!Number.isFinite(level) || level < 0 || level > 1 || typeof charging !== "boolean") {
      onReading(null);
      return;
    }
    onReading({
      percent: Math.round(level * 100),
      state: charging ? (level === 1 ? "pluggedIn" : "charging") : "battery",
    });
  }

  async function subscribe() {
    let available: Battery;
    try {
      if (typeof source?.getBattery !== "function") return;
      available = await source.getBattery();
    } catch {
      return;
    }
    if (stopped) return;
    battery = available;
    for (const event of batteryEvents) battery.addEventListener(event, publish);
    publish();
  }

  void subscribe();
  return () => {
    stopped = true;
    for (const event of batteryEvents) battery?.removeEventListener(event, publish);
    battery = undefined;
  };
}
