import assert from "node:assert/strict";
import { test } from "node:test";
import {
  currentPaletteAction,
  filterPaletteActions,
  paletteShortcut,
  type PaletteAction,
} from "../src/lib/palette-actions.ts";

const settings = { id: "settings", kind: "settings", section: "general", label: "Général", hint: "Open settings" } as const;
const device = { id: "device", kind: "device", server: "relay", code: "123 456", label: "Office   PC", hint: "Saved device" } as const;
const session = { id: "session", kind: "session", sessionId: "desktop", server: "private-session.example.test:443", code: "987 654", instance: 42, label: "Office PC", hint: "Active session" } as const;
const actions = [settings, device, session] as const;

test("palette search normalizes Unicode, case, whitespace and device codes", () => {
  assert.deepEqual(filterPaletteActions(actions, "  GE\u0301NE\u0301RAL "), [settings]);
  assert.deepEqual(filterPaletteActions(actions, "open\t settings"), [settings]);
  const matches = filterPaletteActions(actions, " OFFICE\nPC ");
  assert.deepEqual(matches, [device, session]);
  assert.equal(matches[0], device);
  assert.equal(matches[1], session);
  assert.deepEqual(filterPaletteActions(actions, "23\t45"), [device]);
  assert.deepEqual(filterPaletteActions(actions, "relay"), []);
  assert.deepEqual(filterPaletteActions(actions, " \n "), actions);
});

test("palette search matches session codes across whitespace and excludes relay and instance metadata", () => {
  assert.deepEqual(filterPaletteActions(actions, "98\t7\n 654"), [session]);
  assert.deepEqual(filterPaletteActions(actions, "87\t65"), [session]);
  for (const query of [session.server, "private-session", String(session.instance)]) {
    assert.deepEqual(filterPaletteActions(actions, query), [], query);
  }
});

test("palette search finds a saved device by alias, original name and numeric code", () => {
  const saved = {
    ...device,
    label: "회의실   PC",
    searchName: "서울   Workstation",
    server: "private relay",
  } satisfies PaletteAction;
  const candidates = [settings, saved, session];

  for (const query of [
    "  회의실\tpc ".normalize("NFD"),
    " 서울\nWORKSTATION ".normalize("NFD"),
    "23\t4\n5",
  ]) {
    const matches = filterPaletteActions(candidates, query);
    assert.equal(matches.length, 1, query);
    assert.equal(matches[0], saved, query);
  }
  for (const query of ["private relay", "23-45", "２３４５"]) {
    assert.deepEqual(filterPaletteActions(candidates, query), [], query);
  }
});

test("palette search matches Korean names, aliases, sessions and settings across NFC and NFD", () => {
  for (const [labelForm, queryForm] of [["NFC", "NFD"], ["NFD", "NFC"]] as const) {
    const koreanDevice = {
      ...device,
      label: "회의실 노트북".normalize(labelForm),
      searchName: "서울 업무용".normalize(labelForm),
      server: "비공개 기기 중계.example.test:443".normalize(labelForm),
    } satisfies PaletteAction;
    const koreanSession = {
      ...session,
      label: "원격 데스크톱".normalize(labelForm),
      server: "비공개 세션 중계.example.test:443".normalize(labelForm),
    } satisfies PaletteAction;
    const koreanSettings = { ...settings, label: "일반 설정".normalize(labelForm) };
    const candidates = [koreanDevice, koreanSession, koreanSettings];

    for (const [query, expected] of [
      ["회의실", koreanDevice],
      ["서울 업무용", koreanDevice],
      ["데스크톱", koreanSession],
      ["일반 설정", koreanSettings],
    ] as const) {
      assert.deepEqual(filterPaletteActions(candidates, query.normalize(queryForm)), [expected], query);
    }

    for (const query of [koreanDevice.server, koreanSession.server, "비공개", "example.test:443"]) {
      assert.deepEqual(filterPaletteActions(candidates, query.normalize(queryForm)), [], query);
    }
  }
});

test("duplicate device names keep their input order, references and distinct targets", () => {
  const first = { ...device, searchName: "Shared Workstation" } satisfies PaletteAction;
  const second = {
    ...first,
    id: "second-device",
    code: "654 321",
    label: "Spare PC",
  } satisfies PaletteAction;
  const candidates = [second, settings, first, session];
  const matches = filterPaletteActions(candidates, "shared\tworkstation");

  assert.equal(matches.length, 2);
  assert.equal(matches[0], second);
  assert.equal(matches[1], first);
  assert.equal(currentPaletteAction(candidates, { ...first, searchName: "Old name" }), first);
  assert.equal(currentPaletteAction(candidates, { ...second, code: first.code }), null);
});

test("palette shortcut requires one primary modifier and a fresh, unhandled K", () => {
  const ctrlK = {
    key: "k",
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
    keyCode: 75,
  };
  assert.equal(paletteShortcut(ctrlK), true);
  assert.equal(paletteShortcut({ ...ctrlK, key: "K", ctrlKey: false, metaKey: true }), true);
  for (const override of [
    { key: "j" }, { ctrlKey: false }, { metaKey: true }, { altKey: true },
    { shiftKey: true }, { repeat: true }, { isComposing: true },
    { defaultPrevented: true }, { keyCode: 229 },
  ]) {
    assert.equal(paletteShortcut({ ...ctrlK, ...override }), false, JSON.stringify(override));
  }
});

test("palette selection resolves the current object only for a unique, unchanged target", () => {
  for (const action of actions) {
    assert.equal(currentPaletteAction(actions, { ...action, label: "Old label", hint: "" }), action);
  }

  const stale: PaletteAction[] = [
    { ...settings, id: "missing" },
    { ...settings, section: "server" },
    { ...device, server: "other" },
    { ...device, code: "456789" },
    { ...session, sessionId: "closed" },
    { ...session, server: "other" },
    { ...session, code: "987655" },
    { ...session, instance: 43 },
    { ...device, id: settings.id },
  ];
  for (const action of stale) {
    assert.equal(currentPaletteAction(actions, action), null, JSON.stringify(action));
  }
  assert.equal(currentPaletteAction([...actions, device], device), null);
  assert.equal(currentPaletteAction([{ ...session, id: device.id }, ...actions], device), null);
});

test("home palette selection requires a unique action with the same tool and relay", () => {
  const search = {
    id: "home-search",
    kind: "home",
    tool: "search",
    server: "relay",
    label: "기기 검색",
    hint: "Find devices",
  } as const satisfies PaletteAction;
  const updated = { ...search, label: "Find devices", hint: "기기 검색" };
  const grid = { ...search, tool: "grid" } as const;
  const otherRelay = { ...search, server: "other" };
  const replacement = { ...device, id: search.id };

  assert.equal(currentPaletteAction([updated], search), updated);
  assert.equal(currentPaletteAction([otherRelay], search), null);
  assert.equal(currentPaletteAction([grid], search), null);
  assert.equal(currentPaletteAction([replacement], search), null);
  assert.equal(currentPaletteAction([search, updated], search), null);
  assert.equal(currentPaletteAction([replacement, search], search), null);
  assert.equal(currentPaletteAction(actions, search), null);
  assert.equal(currentPaletteAction(actions, grid), null);
  assert.deepEqual(filterPaletteActions([...actions, search], "기기 검색"), [search]);
  assert.deepEqual(filterPaletteActions([...actions, search], "find devices"), [search]);
});
