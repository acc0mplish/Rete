import { strict as assert } from "node:assert";
import { test } from "node:test";
import type {
  ConnectionChoice,
  ConnectionMode,
  ConnectionPreset,
} from "../src/lib/connectionChoice.ts";
import {
  CONNECTION_CHOICE_KEY,
  CONNECTION_MODES,
  CONNECTION_PRESETS,
  formatConnectionChoice,
  loadConnectionChoice,
  parseConnectionChoice,
  saveConnectionChoice,
} from "../src/lib/connectionChoice.ts";

function createMemoryStorage(
  options: {
    readonly initial?: Readonly<Record<string, string>>;
    readonly failGet?: boolean;
    readonly failSet?: boolean;
  } = {},
) {
  const values = new Map<string, string>(Object.entries(options.initial ?? {}));
  const storage = {
    getItem(key: string): string | null {
      if (options.failGet) throw new Error("blocked read");
      return values.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      if (options.failSet) throw new Error("blocked write");
      values.set(key, value);
    },
  };
  return { storage, values };
}

function installLocalStorage(descriptor: PropertyDescriptor | null): () => void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  if (descriptor === null) {
    Reflect.deleteProperty(globalThis, "localStorage");
  } else {
    Object.defineProperty(globalThis, "localStorage", { ...descriptor, configurable: true });
  }
  return () => {
    if (previous) {
      Object.defineProperty(globalThis, "localStorage", previous);
    } else {
      Reflect.deleteProperty(globalThis, "localStorage");
    }
  };
}

test("parser accepts every allowlisted connection mode and quality preset", () => {
  const modes: readonly ConnectionMode[] = CONNECTION_MODES;
  const presets: readonly ConnectionPreset[] = CONNECTION_PRESETS;

  assert.deepEqual(modes, ["desktop", "viewOnly", "extension", "application", "terminal"]);
  assert.deepEqual(presets, ["saver", "balanced", "smooth", "hd", "native"]);

  for (const mode of modes) {
    assert.deepEqual(parseConnectionChoice(JSON.stringify({ mode })), { mode });
    for (const preset of presets) {
      const choice: ConnectionChoice = { mode, preset };
      assert.deepEqual(parseConnectionChoice(JSON.stringify(choice)), choice);
    }
  }
  for (const preset of presets) {
    assert.deepEqual(parseConnectionChoice(JSON.stringify({ preset })), { preset });
  }
});

test("parser returns null for missing or malformed input and drops unknown values", () => {
  const missingOrMalformed: readonly (string | null | undefined)[] = [
    null,
    undefined,
    "",
    "   ",
    "{",
    '{"mode":"desktop"',
    "not-json",
    "null",
    "true",
    "42",
    '"desktop"',
    "[]",
    '[{"mode":"desktop"}]',
  ];
  for (const raw of missingOrMalformed) {
    assert.equal(parseConnectionChoice(raw), null);
  }

  for (const mode of ["Desktop", "view_only", "", null, 1, true, {}, []]) {
    assert.equal(parseConnectionChoice(JSON.stringify({ mode })), null);
  }
  for (const preset of ["ultra", "Balanced", "", null, 4, false, {}, []]) {
    assert.equal(parseConnectionChoice(JSON.stringify({ preset })), null);
  }

  assert.equal(parseConnectionChoice("{}"), null);
  assert.equal(parseConnectionChoice('{"mode":"Desktop","preset":"ultra"}'), null);
  assert.deepEqual(parseConnectionChoice('{"mode":"desktop","preset":"ultra"}'), { mode: "desktop" });
  assert.deepEqual(parseConnectionChoice('{"mode":"Desktop","preset":"smooth"}'), { preset: "smooth" });
});

test("parser drops injected extra fields and credentials", () => {
  const raw = JSON.stringify({
    mode: "extension",
    preset: "hd",
    token: "synthetic-token",
    password: "synthetic-password",
    apiKey: "synthetic-api-key",
    headers: { authorization: "Bearer synthetic-token" },
  });

  const parsed = parseConnectionChoice(raw);
  assert.deepEqual(parsed, { mode: "extension", preset: "hd" });
  assert.deepEqual(Object.keys(parsed ?? {}).sort(), ["mode", "preset"]);
});

test("formatter serializes only allowlisted fields and strips injected credentials", () => {
  for (const mode of CONNECTION_MODES) {
    assert.equal(formatConnectionChoice({ mode }), JSON.stringify({ mode }));
  }
  for (const preset of CONNECTION_PRESETS) {
    assert.equal(formatConnectionChoice({ preset }), JSON.stringify({ preset }));
  }

  const injected = {
    mode: "terminal",
    preset: "hd",
    token: "synthetic-token",
    password: "synthetic-password",
    apiKey: "synthetic-api-key",
    extra: { headers: ["Bearer synthetic-token"] },
  } as unknown as ConnectionChoice;

  const raw = formatConnectionChoice(injected);
  assert.equal(raw, '{"mode":"terminal","preset":"hd"}');
  assert.equal(raw?.includes("synthetic"), false);
  assert.equal(raw?.includes("token"), false);
  assert.equal(raw?.includes("password"), false);
});

test("formatter returns null when no allowlisted field is present", () => {
  assert.equal(formatConnectionChoice({}), null);
  for (const mode of ["Desktop", "view_only", "", null, 1]) {
    assert.equal(formatConnectionChoice({ mode } as unknown as ConnectionChoice), null);
  }
  for (const preset of ["ultra", "Balanced", "", null, 4]) {
    assert.equal(formatConnectionChoice({ preset } as unknown as ConnectionChoice), null);
  }

  assert.equal(
    formatConnectionChoice({
      mode: "unsupported",
      preset: "smooth",
      token: "synthetic-token",
    } as unknown as ConnectionChoice),
    '{"preset":"smooth"}',
  );
  assert.equal(
    formatConnectionChoice({
      mode: "desktop",
      preset: "ultra",
    } as unknown as ConnectionChoice),
    '{"mode":"desktop"}',
  );
});

test("load returns null and save returns false when localStorage is absent", (t) => {
  t.after(installLocalStorage(null));

  assert.equal(loadConnectionChoice(), null);
  assert.equal(saveConnectionChoice({ mode: "desktop", preset: "balanced" }), false);
});

test("load rejects missing, malformed, and unsupported stored values", (t) => {
  const { storage, values } = createMemoryStorage();
  t.after(installLocalStorage({ value: storage }));

  assert.equal(loadConnectionChoice(), null);
  values.set("unrelated.key", '{"mode":"desktop"}');
  assert.equal(loadConnectionChoice(), null);

  for (const raw of ["{", "null", "[]", '"desktop"', '{"mode":"unsupported"}', '{"preset":"ultra"}']) {
    values.set(CONNECTION_CHOICE_KEY, raw);
    assert.equal(loadConnectionChoice(), null);
  }

  values.set(
    CONNECTION_CHOICE_KEY,
    '{"mode":"terminal","preset":"smooth","token":"synthetic-token"}',
  );
  assert.deepEqual(loadConnectionChoice(), { mode: "terminal", preset: "smooth" });
});

test("save stores only allowlisted fields under the dedicated key and load reads them back", (t) => {
  const { storage, values } = createMemoryStorage();
  t.after(installLocalStorage({ value: storage }));

  const injected = {
    mode: "application",
    preset: "saver",
    token: "synthetic-token",
    password: "synthetic-password",
  } as unknown as ConnectionChoice;

  assert.equal(saveConnectionChoice(injected), true);
  assert.equal(values.size, 1);
  const stored = values.get(CONNECTION_CHOICE_KEY);
  assert.equal(stored, '{"mode":"application","preset":"saver"}');
  assert.equal(stored?.includes("synthetic"), false);
  assert.deepEqual(loadConnectionChoice(), { mode: "application", preset: "saver" });
});

test("save refuses empty or unsupported choices and leaves existing data untouched", (t) => {
  const { storage, values } = createMemoryStorage({
    initial: { [CONNECTION_CHOICE_KEY]: '{"mode":"desktop"}' },
  });
  t.after(installLocalStorage({ value: storage }));

  assert.equal(saveConnectionChoice({}), false);
  assert.equal(
    saveConnectionChoice({ mode: "bogus" } as unknown as ConnectionChoice),
    false,
  );
  assert.equal(
    saveConnectionChoice({ preset: "ultra" } as unknown as ConnectionChoice),
    false,
  );
  assert.equal(values.get(CONNECTION_CHOICE_KEY), '{"mode":"desktop"}');
});

test("load and save recover when storage operations throw", (t) => {
  const { storage } = createMemoryStorage({ failGet: true, failSet: true });
  t.after(installLocalStorage({ value: storage }));

  assert.equal(loadConnectionChoice(), null);
  assert.equal(saveConnectionChoice({ mode: "viewOnly", preset: "balanced" }), false);
});

test("load and save recover when accessing localStorage throws", (t) => {
  t.after(
    installLocalStorage({
      get() {
        throw new Error("blocked storage access");
      },
    }),
  );

  assert.equal(loadConnectionChoice(), null);
  assert.equal(saveConnectionChoice({ mode: "desktop" }), false);
});
