// UI copy: English keys and parameter checks match Rust's typed problem/notice surfaces.
import assert from "node:assert/strict";
import { test } from "node:test";
import { getLang, langFromTag, setLang, t, type MsgKey } from "../src/lib/i18n.ts";
import en from "../src/locales/en.ts";

test("language tags resolve to en", () => {
  for (const tag of ["en", "en-US", "fr-FR", "ja", "zh", "zh-CN", "zh-Hans-CN", "", undefined, null]) {
    assert.equal(langFromTag(tag), "en", String(tag));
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
