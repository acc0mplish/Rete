import { useState } from "react";
import type { RemoteSession } from "../lib/session";
import { isDesktop, selectedRelay, useStore } from "../lib/store";
import { DeviceList } from "./DeviceList";
import { Tile } from "./GridView";

type DeviceView = "grid" | "list";

const COPY = {
  ko: {
    heading: "원격 데스크탑 · 내 장치",
    description: "저장된 PC를 데스크탑 또는 CLI로 연결하세요.",
    count: (n: number) => `저장된 장치 ${n}대`,
    viewLabel: "보기 방식",
    grid: "그리드",
    list: "목록",
    connectByCode: "코드로 연결",
  },
  en: {
    heading: "Remote desktop · My devices",
    description: "Connect saved PCs via desktop or CLI.",
    count: (n: number) => `${n} saved ${n === 1 ? "device" : "devices"}`,
    viewLabel: "View",
    grid: "Grid",
    list: "List",
    connectByCode: "Connect by code",
  },
} as const;

export function MyDevices({ lang, onHome }: { lang: "ko" | "en"; onHome: () => void }) {
  const [view, setView] = useState<DeviceView>("grid");
  const relay = useStore(selectedRelay);
  const devices = useStore((s) => s.devices);
  const sessions = useStore((s) => s.sessions);
  const parked = useStore((s) => s.parkedTabs);
  const copy = COPY[lang];

  const savedCount = devices.filter((d) => d.server === relay.server).length;
  const previews = sessions.filter((s): s is RemoteSession => isDesktop(s) && !parked.includes(s) && s.server === relay.server && s.state === "live");

  return (
    <section className="my-devices" data-view={view} aria-labelledby="my-devices-title">
      <header className="client-section-head">
        <div className="client-section-copy">
          <h1 id="my-devices-title" className="client-section-title">{copy.heading}</h1>
          <p className="client-section-desc">{copy.description}</p>
          <p className="client-section-count">{copy.count(savedCount)}</p>
        </div>
        <div className="client-section-actions">
          <div className="view-toggle" role="group" aria-label={copy.viewLabel}>
            <button type="button" data-testid="devices-view-grid" aria-pressed={view === "grid"}
              onClick={() => setView("grid")}>
              <span aria-hidden="true">▦</span>
              {copy.grid}
            </button>
            <button type="button" data-testid="devices-view-list" aria-pressed={view === "list"}
              onClick={() => setView("list")}>
              <span aria-hidden="true">☰</span>
              {copy.list}
            </button>
          </div>
          <button type="button" className="btn btn-primary" onClick={onHome}>
            {copy.connectByCode}
          </button>
        </div>
      </header>

      {previews.length > 0 && (
        <div className="grid device-previews">
          {previews.map((session) => (
            <Tile key={session.id} s={session} />
          ))}
        </div>
      )}

      <DeviceList />
    </section>
  );
}
