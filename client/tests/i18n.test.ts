// UI copy: English keys and parameter checks match Rust's typed problem/notice surfaces.
import assert from "node:assert/strict";
import { test } from "node:test";
import { getLang, langFromTag, setLang, t, type MsgKey } from "../src/lib/i18n.ts";
import en from "../src/locales/en.ts";
import { ko } from "../src/locales/ko.ts";
import { koControls } from "../src/locales/koControls.ts";
import { koDisplay } from "../src/locales/koDisplay.ts";
import { koMedia } from "../src/locales/koMedia.ts";
import { koSession } from "../src/locales/koSession.ts";
import { moduleText } from "../src/lib/module-i18n.ts";

test("Korean tags resolve to ko and unsupported tags fall back to en", () => {
  for (const tag of ["ko", "ko-KR", "KO-kr", "ko-Kore-KR"]) {
    assert.equal(langFromTag(tag), "ko", tag);
  }
  for (const tag of ["en", "en-US", "fr-FR", "ja", "zh", "zh-CN", "zh-Hans-CN", "", undefined, null]) {
    assert.equal(langFromTag(tag), "en", String(tag));
  }
});

test("explicit locale choices survive reload and take precedence over driver updates", async () => {
  const descriptors = {
    localStorage: Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
    __RETE_LANG__: Object.getOwnPropertyDescriptor(globalThis, "__RETE_LANG__"),
  };
  const values = new Map<string, string>();
  let rejectWrites = false;
  const web = {
    kind: "web",
    setLanguage: async () => assert.fail("the web backend must not receive language writes"),
  } as const;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (rejectWrites) throw new Error("storage unavailable");
        values.set(key, value);
      },
    },
  });
  Object.defineProperty(globalThis, "__RETE_LANG__", { configurable: true, value: "en" });
  const reload = async (stage: string): Promise<typeof import("../src/lib/i18n.ts")> => {
    const url = new URL("../src/lib/i18n.ts", import.meta.url);
    url.search = stage;
    return import(url.href);
  };

  try {
    const initial = await reload("initial");
    assert.equal(initial.getLang(), "en");
    initial.setLang("ko");
    assert.equal(initial.getLang(), "ko");
    assert.equal(values.size, 0, "startup and driver updates must not write a preference");
    assert.equal(await initial.selectLanguage("ko", web), true);
    initial.setLang("en");
    assert.equal(initial.getLang(), "ko");

    const korean = await reload("saved-ko");
    assert.equal(korean.getLang(), "ko");
    assert.equal(await korean.selectLanguage("en", web), true);
    Object.defineProperty(globalThis, "__RETE_LANG__", { configurable: true, value: "ko-KR" });

    const english = await reload("saved-en");
    english.setLang("ko");
    assert.equal(english.getLang(), "en");
    rejectWrites = true;
    assert.equal(await english.selectLanguage("ko", web), false);
    assert.equal(english.getLang(), "ko");
    assert.equal((await reload("failed-write")).getLang(), "en");

    const nativeWrites: string[] = [];
    const desktop = {
      kind: "desktop",
      async setLanguage(next: string) { nativeWrites.push(next); },
    } as const;
    assert.equal(await english.selectLanguage("ko", desktop), false);
    assert.deepEqual(nativeWrites, ["ko"], "local storage failure still updates native language");

    rejectWrites = false;
    assert.equal(await english.selectLanguage("en", desktop), true);
    assert.deepEqual(nativeWrites, ["ko", "en"]);

    const failedNativeSave = Promise.withResolvers<void>();
    const saving = english.selectLanguage("ko", {
      kind: "desktop",
      setLanguage: () => failedNativeSave.promise,
    });
    assert.equal(english.getLang(), "ko");
    failedNativeSave.reject(new Error("native save failed"));
    assert.equal(await saving, false);
    assert.equal((await reload("failed-native-write")).getLang(), "ko");
  } finally {
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("Korean navigation, errors, branding and module lookup", () => {
  const before = getLang();
  try {
    setLang("ko");
    assert.equal(t("tabs.home"), "홈");
    assert.equal(t("settings.language"), "언어");
    assert.equal(t("connect.go"), "연결");
    assert.equal(t("problem.serverUnreachable", { detail: "E_CONN" }), "서버에 연결할 수 없습니다 (E_CONN).");
    assert.match(t("problem.incompatible", { server: 3, client: 2 }), /Rete를 업데이트/);
    assert.match(t("problem.incompatible", { server: 1, client: 2 }), /서버를 업데이트/);
    assert.equal(t("session.typed", { n: 5 }), "문자 5개 입력됨");
    assert.equal(t("annotation.pen"), "펜");
    assert.equal(t("app.title"), en["app.title"]);
    assert.equal(moduleText("managementTrust.retry", getLang()), "다시 시도");
    setLang("en");
    assert.equal(t("settings.language"), "Language");
    assert.equal(moduleText("managementTrust.retry", getLang()), "Retry");
  } finally {
    setLang(before);
  }
});

test("monitor layout and display controls have explicit English and Korean copy", () => {
  const keys = [
    "session.layoutSave",
    "session.layoutRestore",
    "session.layoutReset",
    "session.layoutSaved",
    "session.layoutPartial",
    "session.layoutFailed",
    "session.layoutResetDone",
    "session.layoutResetFailed",
    "session.layoutWarning",
    "session.switchDisplay",
    "session.display",
    "session.primary",
    "session.allDisplays",
    "session.showAll",
    "session.showAllHint",
    "session.showAllLimit",
    "session.popOut",
    "session.popIn",
    "session.inWindow",
    "session.popOutHint",
    "session.popOutFailed",
    "session.popoutClosedHint",
  ] as const satisfies readonly MsgKey[];
  const before = getLang();
  try {
    for (const key of keys) {
      assert.ok(Object.hasOwn(en, key), `missing English copy for ${key}`);
      assert.ok(Object.hasOwn(ko, key), `missing Korean copy for ${key}`);
      setLang("en");
      const english = t(key, { n: 42 });
      setLang("ko");
      const korean = t(key, { n: 42 });
      assert.match(english, /[A-Za-z]/, key);
      assert.match(korean, /[가-힣]/, key);
      assert.notEqual(english, key);
      for (const copy of [english, korean]) {
        assert.doesNotMatch(copy, /\{\w+\}/, key);
        if (key === "session.display" || key === "session.showAllLimit") {
          assert.match(copy, /42/, key);
        }
      }
    }
  } finally {
    setLang(before);
  }
});

test("Korean base keys match English and new dictionaries have no overlap", () => {
  assert.deepEqual(Object.keys(ko).sort(), Object.keys(en).sort());
  const seen = new Set<string>();
  assert.equal(koDisplay["mic.resumeAfterProtection"], "다시 보내려면 마이크 전달을 직접 켜세요.");
  assert.equal(en["mic.resumeAfterProtection"], "Turn microphone forwarding back on to resume.");
  for (const [dictionary, count] of [[koSession, 63], [koControls, 63], [koMedia, 73], [koDisplay, 73]] as const) {
    assert.equal(Object.keys(dictionary).length, count);
    for (const [key, message] of Object.entries(dictionary)) {
      assert.ok(!seen.has(key), `duplicate Korean key: ${key}`);
      assert.equal(ko[key as MsgKey], message, key);
      seen.add(key);
    }
  }
});

test("Korean translations render every English placeholder", () => {
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
  const args = { n: 42, server: 3, client: 2, peer: 1, ours: 2, screen: true, input: false };
  const before = getLang();
  try {
    setLang("ko");
    for (const key of Object.keys(ko) as MsgKey[]) {
      const source = en[key];
      const translated = ko[key];
      assert.ok(translated);
      assert.ok(t(key, args).trim(), key);
      if (typeof source === "string" && typeof translated === "string") {
        const names = placeholders(source);
        assert.deepEqual(placeholders(translated), names, key);
        const values = Object.fromEntries(names.map((name) => [name, `<${name}>`]));
        const rendered = t(key, values);
        assert.doesNotMatch(rendered, /\{\w+\}/, key);
        for (const value of Object.values(values)) assert.ok(rendered.includes(value), key);
      } else if (typeof source === "function" && source(args).includes(String(args.n))) {
        assert.ok(t(key, args).includes(String(args.n)), key);
        assert.doesNotMatch(t(key, args), /\{n\}/, key);
      }
    }
  } finally {
    setLang(before);
  }
});

test("Terminal and file transfer failures explain how to resume work", () => {
  const before = getLang();
  try {
    for (const [lang, newTerminal, reconnect, copyAgain] of [
      ["en", /Open a new terminal/, /Reconnect to the remote computer/, /copy and transfer the file again/],
      ["ko", /새 터미널을 여세요/, /원격 컴퓨터에 다시 연결/, /파일을 다시 복사해 전송/],
    ] as const) {
      setLang(lang);
      assert.match(t("terminal.error.expired"), newTerminal);
      const shellError = t("terminal.error.spawnFailed", { detail: "ENOENT: /bin/sh" });
      assert.ok(shellError.includes("ENOENT: /bin/sh"));
      const transfer = t("notice.fileError", { name: "report.txt", reason: t("fileError.closed") });
      assert.match(transfer, /report\.txt/);
      assert.match(transfer, reconnect);
      assert.match(transfer, copyAgain);
      assert.doesNotMatch(transfer, /\{\w+\}/);
    }
  } finally {
    setLang(before);
  }
});

test("Remote files and terminal exit preserve parameters in both languages", () => {
  const before = getLang();
  const names = "report.txt, archive.zip";
  try {
    for (const lang of ["en", "ko"] as const) {
      setLang(lang);
      for (const n of [1, 2]) {
        const files = t("session.remoteFiles", { n, names });
        assert.match(files, new RegExp(`\\b${n}\\b`));
        assert.ok(files.includes(names), files);
      }
      const noCode = t("terminal.exited");
      assert.doesNotMatch(noCode, /\d|undefined/);
      for (const code of [0, 17]) {
        const exited = t("terminal.exited", { code });
        assert.notEqual(exited, noCode);
        assert.match(exited, new RegExp(`\\b${code}\\b`));
      }
    }
  } finally {
    setLang(before);
  }
});

test("Capture errors, USB permissions and display recovery have localized guidance", () => {
  const before = getLang();
  try {
    for (const [lang, capture, permission, recovery] of [
      ["en", /capture this window/, /No permission/, /reconnect/],
      ["ko", /캡처/, /권한/, /다시 연결/],
    ] as const) {
      setLang(lang);
      assert.match(t("apps.failed"), capture);
      const usb = t("camera.permissionHere");
      assert.match(usb, permission);
      assert.match(usb, /vhci-hcd/);
      assert.match(t("extension.privacy"), recovery);
    }
  } finally {
    setLang(before);
  }
});

/** Every English entry substitutes its parameters and is non-empty */
test("English entries substitute parameters and are non-empty", () => {
  const keys = Object.keys(en) as MsgKey[];
  assert.ok(keys.length > 50, "no keys loaded");

  const params = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  const before = getLang();
  try {
    for (const key of keys) {
      setLang("en");
      const raw = t(key);
      const names = params(raw);
      const args = Object.fromEntries(names.map((n) => [n, `<${n}>`]));
      const out = t(key, { ...args, n: 2 });
      assert.doesNotMatch(out, /\{\w+\}/, `en ${key} has unreplaced params: ${out}`);
      for (const n of names) {
        if (n !== "n") assert.ok(out.includes(`<${n}>`), `en ${key} does not use param {${n}}: ${out}`);
      }
      assert.ok(out.trim().length > 0, `en ${key} is empty`);
    }
  } finally {
    setLang(before);
  }
});

test("parameter substitution and plurals", () => {
  const before = getLang();
  try {
    setLang("en");
    assert.equal(t("session.display", { n: 2 }), "Display 2");
    assert.equal(t("session.typed", { n: 1 }), "Typed 1 character");
    assert.equal(t("session.typed", { n: 5 }), "Typed 5 characters");
    assert.equal(t("grid.summary", { n: 1 }), "1 device · Click a screen to take control");
  } finally {
    setLang(before);
  }
});

/** 从 Rust 源码里取出某个枚举的变体名（转成 serde 的 camelCase） */
async function rustVariants(file: string, enumName: string): Promise<string[]> {
  const fs = await import("node:fs/promises");
  const src = await fs.readFile(new URL(file, import.meta.url), "utf8");
  const body = src.split(`pub enum ${enumName} {`)[1]?.split("\n}")[0];
  assert.ok(body, `${file} 里没有找到 enum ${enumName}`);
  return [...body.matchAll(/^ {4}([A-Z]\w*)/gm)].map((m) => m[1][0].toLowerCase() + m[1].slice(1));
}

/** Every Rust Problem / NoticeView has an English entry (Rust sends types only) */
test("Rust Problem / NoticeView have English entries", async () => {
  const problems = await rustVariants("../../crates/rete-link/src/problem.rs", "Problem");
  const notices = await rustVariants("../../crates/rete-link/src/controller/session.rs", "NoticeView");
  for (const k of notices.filter((k) => k.endsWith("Recovered"))) {
    assert.ok(notices.includes(k.replace(/Recovered$/, "Failed")), `${k} 没有对应的 Failed 提示`);
  }
  assert.ok(problems.length >= 15 && problems.includes("certMismatch"), `unexpected parse: ${problems}`);
  assert.deepEqual(notices, [
    "noDisplays",
    "wayland",
    "captureFailed",
    "captureRecovered",
    "audioFailed",
    "audioRecovered",
    "missingPermissions",
    "awdl",
    "windowsToGo",
  ]);
  const before = getLang();
  try {
    setLang("en");
    // xxxRecovered only clears xxxFailed and is never shown (see RECOVERS in messages.ts)
    const shown = notices.filter((k) => !k.endsWith("Recovered"));
    for (const key of [...problems.map((k) => `problem.${k}`), ...shown.map((k) => `notice.${k}`)]) {
      const text = t(key as MsgKey, { detail: "D", server: 3, client: 2 });
      assert.notEqual(text, key, `en is missing key ${key}`);
      assert.ok(ko[key as MsgKey], `ko is missing key ${key}`);
    }
  } finally {
    setLang(before);
  }
});

/** Desktop auto-update: every Rust UpdateProblem has an English entry */
test("Rust UpdateProblem has English entries", async () => {
  const kinds = await rustVariants("../src-tauri/src/update/mod.rs", "UpdateProblem");
  assert.deepEqual(kinds, ["network", "manifest", "corrupted", "declined", "noPermission", "install"]);
  const before = getLang();
  try {
    setLang("en");
    for (const k of kinds) {
      const key = `update.problem.${k}` as MsgKey;
      const text = t(key, { detail: "D" });
      assert.notEqual(text, key, `en is missing key ${key}`);
      assert.ok(ko[key], `ko is missing key ${key}`);
      if (k === "network" || k === "install") assert.ok(text.includes("D"), `en ${key} omits technical detail`);
    }
    assert.notEqual(t("update.channel.prerelease"), t("update.channel.stable"));
  } finally {
    setLang(before);
  }
});

/** 从 Rust 源码里取出一个开放枚举（open_enum!）在 JSON 里的名字：`Back = 0 => "back",` 里的 "back" */
async function rustOpenEnumNames(file: string, enumName: string): Promise<string[]> {
  const fs = await import("node:fs/promises");
  const src = await fs.readFile(new URL(file, import.meta.url), "utf8");
  const body = src.split(`pub enum ${enumName} {`)[1]?.split("\n    }")[0];
  assert.ok(body, `${file} 里没有找到 enum ${enumName}`);
  return [...body.matchAll(/^\s+[A-Z]\w* = \d+ => "(\w+)",/gm)].map((m) => m[1]);
}

test("direct-path diagnostics have English explanations", async () => {
  const states = await rustOpenEnumNames("../../crates/rete-proto/src/session.rs", "PathState");
  for (const state of ["punchFailed", "handshakeFailed", "relayFaster"]) assert.ok(states.includes(state));
  const previous = getLang();
  try {
    setLang("en");
    for (const state of states) {
      const key = `route.state.${state}` as MsgKey;
      assert.notEqual(t(key), key);
    }
  } finally {
    setLang(previous);
  }
});

/** Every SystemAction has an English entry (keys use the JSON names) */
test("Rust SystemAction has English entries", async () => {
  const actions = await rustOpenEnumNames("../../crates/rete-proto/src/session.rs", "SystemAction");
  assert.ok(actions.includes("back") && actions.includes("quickSettings") && actions.length >= 10, `解析结果不对: ${actions}`);
  const before = getLang();
  try {
    setLang("en");
    for (const a of actions) {
      const key = `action.${a}` as MsgKey;
      assert.notEqual(t(key), key, `en is missing key ${key}`);
    }
  } finally {
    setLang(before);
  }
});

test("version mismatch tells which side to update and keeps detail", () => {
  const before = getLang();
  try {
    setLang("en");
    assert.match(t("problem.incompatible", { server: 3, client: 2 }), /please update Rete/);
    assert.match(t("problem.incompatible", { server: 1, client: 2 }), /please update the server/);
    assert.equal(t("notice.captureFailed", { detail: "AcquireNextFrame: 0x887A0026" }), "Screen capture failed on the remote computer, retrying: AcquireNextFrame: 0x887A0026");
    assert.equal(t("problem.kicked"), "The remote user disconnected you");
  } finally {
    setLang(before);
  }
});

test("remote Mac missing permissions explains which permission is missing", () => {
  const before = getLang();
  try {
    setLang("en");
    const both = t("notice.missingPermissions", { screen: true, input: true });
    const screen = t("notice.missingPermissions", { screen: true, input: false });
    const input = t("notice.missingPermissions", { screen: false, input: true });
    assert.equal(new Set([both, screen, input]).size, 3, "en: the three cases must differ");
    const [rec, acc, reopen] = ["Screen & System Audio Recording", "Accessibility", "reopen"];
    assert.ok(both.includes(rec) && both.includes(acc) && both.includes(reopen), both);
    assert.ok(screen.includes(rec) && !screen.includes(acc) && screen.includes(reopen), screen);
    // Accessibility takes effect immediately; no reopen needed
    assert.ok(input.includes(acc) && !input.includes(rec) && !input.includes(reopen), input);
  } finally {
    setLang(before);
  }
});
