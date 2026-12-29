import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  observeMobileRole, projectMobileRole, type MobileRoleHistory,
  type MobileRoleDto,
  type MobileRoleScope,
} from "../../management/mobileRole.ts";
import { createTestServer } from "../vite-test-cache.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
type MobileRoleModule = typeof import("../../src/components/management/MobileRole.tsx");
let MobileRole: MobileRoleModule["MobileRole"];

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    envFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    oxc: { jsx: { runtime: "automatic" } },
  });
  const component: MobileRoleModule = await vite.ssrLoadModule("/src/components/management/MobileRole.tsx");
  MobileRole = component.MobileRole;
});

after(async () => { await vite?.close(); });

const binding = { organizationId: "org", siteId: "site" };
const scopeBase: MobileRoleScope = { ...binding, deviceId: "synthetic-phone", generation: 3, observationEpoch: 1, allowed: true };
const base: MobileRoleDto = Object.freeze({
  ...binding, deviceId: scopeBase.deviceId,
  generation: scopeBase.generation, observationEpoch: 1, sequence: 1,
  platform: "android",
  role: "controller",
  display: "not-applicable",
  input: "enabled",
  lastSeenAt: Date.UTC(2026, 11, 30, 12, 34, 56),
  delayed: false,
});
const lastSeenAt = Date.UTC(2026, 11, 30, 12, 34, 56);

type RenderOptions = Partial<MobileRoleScope> & { language?: "ko" | "en" };

function render(dto: MobileRoleDto | null, options: RenderOptions = {}): string {
  const { language = "ko", ...overrides } = options;
  return renderToStaticMarkup(createElement(MobileRole, {
    dto,
    scope: {
      ...binding, ...overrides, deviceId: overrides.deviceId ?? scopeBase.deviceId,
      generation: overrides.generation ?? scopeBase.generation,
      observationEpoch: overrides.observationEpoch ?? scopeBase.observationEpoch,
      allowed: overrides.allowed ?? true,
    },
    language,
  }));
}
test("projects an accepted controller as a frozen copy with only the contract fields", () => {
  const raw = Object.freeze({ ...base, extra: "synthetic-extra" });
  const projected = projectMobileRole(raw, scopeBase);
  assert.ok(projected);
  assert.notStrictEqual(projected, raw);
  assert.deepEqual(projected, base);
  assert.ok(Object.isFrozen(projected));
  assert.equal(projectMobileRole(raw, { ...scopeBase, allowed: false }), null);
  assert.equal(projectMobileRole(null, scopeBase), null);
});
test("rejects invalid values, changed identity, non-current scope, and nonaccepted roles", () => {
  for (const change of [{ organizationId: "other" }, { siteId: "other" }]) {
    assert.equal(projectMobileRole(base, { ...scopeBase, ...change }), null);
    assert.match(render({ ...base, delayed: true }, change), /data-reason="unmatched"/);
    assert.match(render({ ...base, ...change }, change), /data-state="accepted"/);
  }
  const invalid: unknown[] = [
    { ...base, observationEpoch: 0 }, { ...base, sequence: undefined },
    null, [], "dto", { ...base, organizationId: undefined }, { ...base, siteId: "" },
    { ...base, generation: 0 }, { ...base, generation: 1.5 }, { ...base, generation: "3" },
    { ...base, platform: "windows" }, { ...base, role: "viewer" },
    { ...base, display: "offline" }, { ...base, input: "typing" },
    { ...base, lastSeenAt: 1.5 }, { ...base, lastSeenAt: Number.NaN },
    { ...base, lastSeenAt: "2026-12-30T12:34:56.000Z" }, { ...base, delayed: 1 },
    { ...base, deviceId: "synthetic-other" }, { ...base, generation: 2 },
  ];
  for (const value of invalid) assert.equal(projectMobileRole(value, scopeBase), null);
  assert.equal(projectMobileRole(base, { ...scopeBase, generation: 4 }), null);
  assert.equal(projectMobileRole(base, { ...scopeBase, deviceId: "synthetic-other" }), null);
});
test("forces iOS shares to view-only and suppresses enabled input on non-active Android shares", () => {
  assert.equal(projectMobileRole(
    { ...base, platform: "ios", role: "share", display: "active", input: "enabled" }, scopeBase,
  )?.input, "view-only");
  assert.equal(projectMobileRole(
    { ...base, platform: "ios", role: "share", display: "stale", input: "disabled" }, scopeBase,
  )?.input, "view-only");
  for (const display of ["stopped", "stale", "unknown", "not-applicable"] as const) {
    assert.equal(projectMobileRole(
      { ...base, role: "share", display, input: "enabled" }, scopeBase,
    )?.input, "unknown", display);
  }
  assert.equal(projectMobileRole(
    { ...base, role: "share", display: "active", input: "enabled" }, scopeBase,
  )?.input, "enabled");
  assert.equal(projectMobileRole(base, scopeBase)?.input, "enabled");
});
test("active Android input requires a timely report with a receipt time", () => {
  for (const role of ["share", "controller"] as const) {
    for (const change of [{ delayed: true }, { lastSeenAt: null }]) {
      const dto = { ...base, role, display: "active" as const, ...change };
      assert.equal(projectMobileRole(dto, scopeBase)?.input, "unknown");
      assert.doesNotMatch(render(dto, { language: "en" }), /Input enabled/);
    }
  }
});
test("renders an accepted controller in Korean and an iOS view-only share in English", () => {
  const ko = render(base, { language: "ko" });
  assert.match(ko, /data-state="accepted"/);
  assert.match(ko, /data-device-id="synthetic-phone"/);
  assert.match(ko, /data-generation="3"/);
  assert.match(ko, /data-role="controller"/);
  assert.match(ko, /제어기/);
  assert.match(ko, /입력 허용/);

  const en = render(
    { ...base, platform: "ios", role: "share", display: "active", input: "enabled" },
    { language: "en" },
  );
  assert.match(en, /data-role="share"/);
  assert.match(en, /data-input="view-only"/);
  assert.match(en, /View only/);
  assert.doesNotMatch(en, /Input enabled/);
});
test("labels last seen time for delayed and stale states without claiming outage", () => {
  const copies = [
    { language: "ko" as const, input: "입력 상태 알 수 없음", enabled: "입력 허용", seen: "마지막 확인" },
    { language: "en" as const, input: "Input unknown", enabled: "Input enabled", seen: "Last seen" },
  ];
  for (const { language, input, enabled, seen } of copies) {
    const html = render(
      { ...base, role: "share", display: "stale", input: "enabled", lastSeenAt, delayed: false },
      { language },
    );
    assert.match(html, /data-display="stale"/);
    assert.match(html, /data-input="unknown"/);
    assert.match(html, new RegExp(input));
    assert.doesNotMatch(html, new RegExp(enabled));
    assert.match(html, /data-testid="mobile-role-last-seen"/);
    assert.match(html, new RegExp(seen));
    assert.match(html, /<time date[Tt]ime="2026-12-30T12:34:56\.000Z">2026-12-30 12:34:56 UTC<\/time>/);
    assert.doesNotMatch(html, /outage|offline|장애|오프라인/i);
  }

  const delayed = render(
    { ...base, role: "share", display: "active", input: "enabled", lastSeenAt: null, delayed: true },
    { language: "en" },
  );
  assert.match(delayed, /data-delayed="true"/);
  assert.match(delayed, /Report delayed/);
  assert.match(delayed, /Last seen time unavailable/);
  assert.doesNotMatch(delayed, /outage|offline/i);
});
test("omits role details on denial, missing DTO, changed generation, or changed device", () => {
  const denied = render(
    { ...base, role: "share", display: "active", input: "enabled" },
    { language: "en", allowed: false },
  );
  assert.match(denied, /data-state="cleared"/);
  assert.match(denied, /data-reason="denied"/);
  assert.match(denied, /No mobile role is visible in the current scope/);
  assert.doesNotMatch(denied, /data-role=|data-device-id=|synthetic-phone|Controller|Screen share|Input enabled/);

  const missing = render(null, { language: "en" });
  assert.match(missing, /data-reason="unavailable"/);
  assert.match(missing, /No mobile role was returned/);

  const old = render({ ...base, generation: 2 }, { language: "en" });
  assert.match(old, /data-reason="unmatched"/);
  assert.match(old, /No mobile role matches this device and generation/);
  assert.doesNotMatch(old, /data-generation=|synthetic-phone/);

  const other = render({ ...base, deviceId: "synthetic-other" }, { language: "en" });
  assert.match(other, /data-reason="unmatched"/);

  const current = render(
    { ...base, role: "share", display: "active", input: "disabled" },
    { language: "en" },
  );
  assert.match(current, /data-state="accepted"/);
  assert.match(current, /data-role="share"/);
  assert.match(current, /data-generation="3"/);
  assert.match(current, /Input disabled/);
});
test("switching devices and denied access retain only sequence fences", () => {
  let history: MobileRoleHistory = { marks: new Map(), current: null };
  function show(dto: MobileRoleDto | null, allowed = true, observationEpoch = 1) {
    const scope = { ...scopeBase, deviceId: dto?.deviceId ?? base.deviceId, observationEpoch, allowed };
    history = observeMobileRole(history, projectMobileRole(dto, scope));
    return history.current;
  }
  const active = { ...base, role: "share", display: "active" } as const;
  assert.equal(show({ ...active, sequence: 2, display: "stopped", input: "disabled" })?.display, "stopped");
  const stopped = { ...active, sequence: 2, display: "stopped", input: "disabled", delayed: true } as const;
  assert.deepEqual(show(stopped), stopped);
  assert.deepEqual(show({ ...active, sequence: 2, delayed: true }), stopped);
  assert.equal(show({ ...active, deviceId: "phone-b" })?.input, "enabled");
  assert.equal(show(active), null);
  assert.equal(show({ ...active, sequence: 5 })?.input, "enabled");
  assert.equal(show(null, false), null);
  assert.equal(show({ ...active, sequence: 4 }), null);
  assert.equal(show({ ...active, sequence: 5 }), null);
  for (const mark of history.marks.values()) {
    assert.deepEqual(Object.keys(mark).sort(), ["generation", "observationEpoch", "sequence"]);
  }
  assert.equal(show({ ...active, sequence: 6 })?.input, "enabled");
  assert.equal(show(null), null);
  assert.equal(show({ ...active, sequence: 6 }), null);
  assert.equal(show(null, false), null);
  assert.equal(show({ ...active, sequence: 99 }, true, 2), null);
  assert.equal(show({ ...active, observationEpoch: 2 }, true, 2)?.input, "enabled");
});
