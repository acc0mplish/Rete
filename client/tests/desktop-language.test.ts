import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import type { Backend } from "../src/lib/api.ts";

function desktopBackend(invoke: (command: string, args: object) => Promise<void>): Backend {
  const source = readFileSync(new URL("../src/lib/backend/tauri.ts", import.meta.url), "utf8")
    .replace(/^import[\s\S]*?from "[^"]+";\r?\n/gm, "")
    .replace(/^export function tauriBackend/m, "function tauriBackend");
  return runInNewContext(stripTypeScriptTypes(source) + "\ntauriBackend();", {
    invoke,
    ConsoleLink: class {},
    getCurrentWindow: () => ({}),
    reportFirstPaint: async () => {},
  });
}

test("desktop preference saves stay ordered after a language save fails", async () => {
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const calls: { command: string; args: object }[] = [];
  const backend = desktopBackend((command, args) => {
    calls.push({ command, args: { ...args } });
    if (calls.length === 1) return first.promise;
    if (calls.length === 2) return second.promise;
    return Promise.resolve();
  });

  const failure = new Error("language save failed");
  const rejected = assert.rejects(backend.setLanguage("ko"), (error) => error === failure);
  const remaining = Promise.allSettled([backend.setLanguage("en"), backend.setTheme("light")]);

  const firstCall = { command: "set_language", args: { lang: "ko" } };
  const secondCall = { command: "set_language", args: { lang: "en" } };
  await setImmediate();
  assert.deepEqual(calls, [firstCall]);

  first.reject(failure);
  await rejected;
  await setImmediate();
  assert.deepEqual(calls, [firstCall, secondCall]);

  second.resolve();
  assert.deepEqual(await remaining, [
    { status: "fulfilled", value: undefined },
    { status: "fulfilled", value: undefined },
  ]);
  assert.deepEqual(calls, [firstCall, secondCall, { command: "set_theme", args: { theme: "light" } }]);
});
