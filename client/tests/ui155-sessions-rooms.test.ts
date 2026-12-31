import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestServer } from "./vite-test-cache.ts";
import { activeSessionTabs } from "../src/lib/room-surface.ts";
import type * as GroupView from "../src/components/GroupSessions.tsx";

const src = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

test("active tabs stay separate from parked tabs and keep their order", () => {
  const first = { id: "first" };
  const second = { id: "second" };
  const parked = { id: "parked" };
  const sessions = [first, parked, second];
  const parkedTabs = [parked];
  const tabs = activeSessionTabs(sessions, parkedTabs);
  assert.deepEqual(tabs, [first, second]);
  assert.notEqual(tabs, sessions);
  assert.deepEqual(sessions, [first, parked, second]);
  assert.deepEqual(activeSessionTabs([], []), []);
});

test("room surface exposes only the active tabs helper", () => {
  const surface = src("lib/room-surface.ts");
  assert.equal((surface.match(/\bexport\b/g) ?? []).length, 1);
  assert.match(surface, /export function activeSessionTabs/);
  assert.doesNotMatch(
    surface,
    /roomControls|guestInviteLimits|ROOM_SURFACE|RoomSurfaceAvailability|ROOM_GUEST_TTL_MS|MAX_ROOM_RETENTION_MS/,
  );
});

test("sessions page shows compact room status without dead controls or fixtures", () => {
  const dest = src("components/ProDestination.tsx");
  const groups = src("components/GroupSessions.tsx");
  const css = src("components/GroupSessions.css");
  assert.match(dest, /page === "sessions"[\s\S]{0,600}<GroupsDestination/);
  assert.match(dest, /data-testid="sessions-new"[\s\S]{0,120}onClick=\{onHome\}/);
  assert.match(dest, /<GroupRooms ko=\{ko\} \/>[\s\S]{0,80}<GroupTabs ko=\{ko\} \/>/);
  assert.match(groups, /export function GroupRooms\(\{ ko \}: \{ ko: boolean \}\)/);
  assert.match(groups, /activeSessionTabs\(sessions, parkedTabs\)/);
  assert.match(groups, /data-testid="group-rooms"/);
  assert.match(groups, /data-testid="group-rooms-unavailable"/);
  assert.match(groups, /data-testid="group-tabs"/);
  // No invented feature switches, disabled placeholders, or synthetic guest policy.
  assert.doesNotMatch(
    groups,
    /roomControls|guestInviteLimits|ROOM_SURFACE|disabled=|group-create-room|group-issue-invite|group-guest-invite|group-room-participants|group-room-empty/,
  );
  assert.doesNotMatch(groups, /browser|브라우저/i);
  assert.doesNotMatch(
    css,
    /group-rooms-head|group-room-actions|group-action|group-room-participants|group-guest|group-room-empty/,
  );
  // The product screen must not create rooms from fixture gates or module flags.
  for (const source of [dest, groups]) {
    assert.doesNotMatch(source, /openLocalRoom|openLocalGuestRoom|FIXTURE_GATES|ROOM_GUEST_SOURCE|VITE_RETE_|fetch\(/);
  }
});

test("sessions page renders unavailable rooms status and keeps real tabs usable", async (test) => {
  const source = "/src/components/GroupSessions.tsx";
  const fixtureId = "\0ui155-sessions-store-fixture";
  const vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    envFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [react(), {
      name: "ui155-sessions-store-fixture",
      enforce: "pre",
      resolveId(id, importer) {
        if (id === "../lib/store" && importer?.replaceAll("\\", "/").endsWith(source)) return fixtureId;
      },
      load(id) {
        if (id !== fixtureId) return;
        return `
          const parked = { id: "s3", kind: "desktop", title: "Parked desktop", mode: "desktop" };
          export const tabState = {
            sessions: [
              { id: "s1", kind: "desktop", title: "Lab desktop", mode: "desktop" },
              { id: "s2", kind: "terminal", title: "Terminal tab", mode: "terminal" },
              parked,
            ],
            parkedTabs: [parked],
            view: "s1",
          };
          export const selected = [];
          export const store = { setView: (id) => selected.push(id) };
          export const useStore = (selector) => selector(tabState);
          export const useSessionTitle = (session) => session.title;
          export const showGrid = (state) =>
            state.sessions.some((s) => s.kind === "desktop" && !state.parkedTabs.includes(s));
        `;
      },
    }],
  });
  test.after(() => vite.close());
  const view = await vite.ssrLoadModule(source) as typeof GroupView;

  const koRooms = renderToStaticMarkup(createElement(view.GroupRooms, { ko: true }));
  assert.match(koRooms, /data-testid="group-rooms"/);
  assert.match(koRooms, /<h2[^>]*>협업 룸<\/h2>/);
  assert.match(
    koRooms,
    /role="status" data-testid="group-rooms-unavailable"[^>]*>이 서버에는 협업 룸 서비스가 연결되어 있지 않아 방 생성과 게스트 초대를 사용할 수 없습니다\./,
  );
  assert.doesNotMatch(koRooms, /이 서버에서는|지원하지 않습니다/);
  assert.doesNotMatch(koRooms, /일회용|보기 전용|60초|참여자|호스트|방 만들기/);

  const enRooms = renderToStaticMarkup(createElement(view.GroupRooms, { ko: false }));
  assert.match(enRooms, /<h2[^>]*>Collaboration rooms<\/h2>/);
  assert.match(
    enRooms,
    /role="status" data-testid="group-rooms-unavailable"[^>]*>The collaboration room service is not connected on this server, so room creation and guest invitations are unavailable\./,
  );
  assert.doesNotMatch(enRooms, /one-time invitation|view-only|60s|Participants|Host approval|Create room/i);

  for (const rooms of [koRooms, enRooms]) {
    assert.doesNotMatch(
      rooms,
      /<button|disabled=|group-create-room|group-issue-invite|group-guest-invite|group-guest-unavailable|group-room-participants|group-room-empty/,
    );
  }
  assert.doesNotMatch(koRooms + enRooms, /openLocalRoom|FIXTURE/);

  const koTabs = renderToStaticMarkup(createElement(view.GroupTabs, { ko: true }));
  assert.match(koTabs, /data-testid="group-tabs"/);
  assert.match(koTabs, /aria-label="활성 탭"/);
  assert.match(koTabs, /이 기기에 열려 있는 세션입니다\./);
  assert.doesNotMatch(koTabs, /브라우저|browser/i);
  assert.match(koTabs, /Lab desktop/);
  assert.match(koTabs, /Terminal tab · 원격 CLI/);
  assert.match(koTabs, /aria-current="page"/);
  assert.match(koTabs, /data-testid="open-grid"/);
  assert.doesNotMatch(koTabs, /Parked desktop/);
  assert.ok(koTabs.indexOf("group-tabs") >= 0);
  // The room section comes before the ordinary tabs in the page composition.
  const dest = src("components/ProDestination.tsx");
  assert.match(dest, /<GroupRooms ko=\{ko\} \/>[\s\S]{0,80}<GroupTabs ko=\{ko\} \/>/);

  const enTabs = renderToStaticMarkup(createElement(view.GroupTabs, { ko: false }));
  assert.match(enTabs, /aria-label="Active tabs"/);
  assert.match(enTabs, /Sessions open on this device\./);
  assert.doesNotMatch(enTabs, /browser/i);
  assert.match(enTabs, /Lab desktop/);
  assert.match(enTabs, /Terminal tab · Remote CLI/);
  assert.match(enTabs, /data-testid="open-grid"/);
  assert.doesNotMatch(enTabs, /Parked desktop/);
});
