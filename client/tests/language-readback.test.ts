import assert from "node:assert/strict";
import { test } from "node:test";
import type { Lang } from "../src/lib/i18n.ts";

const languageKey = "rete.language";

for (const kind of ["web", "desktop"] as const) {
  for (const fault of ["ignored write", "different value", "read exception"] as const) {
    test(`${kind}: detects ${fault} and persists the language on retry`, async () => {
      const document = { documentElement: { lang: "" }, title: "" };
      const values = new Map<string, string>();
      const calls: string[][] = [];
      let faultActive = true;
      const storage = {
        getItem(key: string) {
          calls.push(["read", key]);
          if (faultActive && fault === "read exception") throw new Error("Read blocked");
          return values.get(key) ?? null;
        },
        setItem(key: string, value: string) {
          calls.push(["write", key, value]);
          if (faultActive && fault === "ignored write") return;
          values.set(key, faultActive && fault === "different value" ? "en" : value);
        },
      };
      const backend = {
        kind,
        async setLanguage(next: Lang) {
          calls.push(["native", next]);
        },
      };
      const globals = { localStorage: storage, document, __RETE_LANG__: "en" };
      const descriptors = Object.getOwnPropertyDescriptors(globalThis);
      const reload = async (stage: string): Promise<typeof import("../src/lib/i18n.ts")> => {
        const url = new URL("../src/lib/i18n.ts", import.meta.url);
        url.search = new URLSearchParams({ kind, fault, stage }).toString();
        return import(url.href);
      };
      const saveCalls = [["write", languageKey, "ko"], ["read", languageKey]];
      if (kind === "desktop") saveCalls.push(["native", "ko"]);

      try {
        for (const [key, value] of Object.entries(globals)) {
          Object.defineProperty(globalThis, key, { configurable: true, value });
        }
        const initial = await reload("initial");
        assert.equal(initial.getLang(), "en");
        assert.equal(document.documentElement.lang, "en");
        calls.length = 0;
        const failedSave = initial.selectLanguage("ko", backend);
        assert.equal(initial.getLang(), "ko");
        assert.equal(document.documentElement.lang, "ko");
        assert.equal(await failedSave, false);
        assert.deepEqual(calls, saveCalls);
        const failedValue = {
          "ignored write": undefined,
          "different value": "en",
          "read exception": "ko",
        }[fault];
        assert.equal(values.get(languageKey), failedValue);

        if (fault === "different value") {
          Object.defineProperty(globalThis, "__RETE_LANG__", { configurable: true, value: "ko" });
        }
        const afterFailure = await reload("after-failure");
        assert.equal(afterFailure.getLang(), "en");
        assert.equal(document.documentElement.lang, "en");

        faultActive = false;
        Object.defineProperty(globalThis, "__RETE_LANG__", { configurable: true, value: "en" });
        calls.length = 0;
        assert.equal(await initial.selectLanguage("ko", backend), true);
        assert.deepEqual(calls, saveCalls);
        assert.equal(values.get(languageKey), "ko");
        const afterRetry = await reload("after-retry");
        assert.equal(afterRetry.getLang(), "ko");
        assert.equal(document.documentElement.lang, "ko");
      } finally {
        for (const key of Object.keys(globals)) {
          const descriptor = descriptors[key];
          if (descriptor) Object.defineProperty(globalThis, key, descriptor);
          else Reflect.deleteProperty(globalThis, key);
        }
      }
    });
  }
}
