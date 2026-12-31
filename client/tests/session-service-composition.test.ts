import test from "node:test";
import assert from "node:assert/strict";
import {
  composeSessionServices,
  selectSessionServices,
  type SessionServicesProvider,
  type SessionServicesSnapshot,
} from "../src/lib/session-services.ts";

function session(overrides: Record<string, unknown> = {}) {
  return {
    id: "s1",
    kind: "desktop",
    state: "live",
    mode: "desktop",
    viewOnly: false,
    viewOnlyPending: false,
    viewOnlyLocked: false,
    qualityConnection: "conn-1",
    transportEpoch: 7,
    ...overrides,
  };
}

type FakeProvider = SessionServicesProvider & {
  set(value: SessionServicesSnapshot | null): void;
  readonly subscribed: number;
  readonly unsubscribed: number;
  failNext?: "get" | "subscribe";
};

function provider(initial: SessionServicesSnapshot | null): FakeProvider {
  let value = initial;
  const listeners = new Set<() => void>();
  let subscribed = 0;
  let unsubscribed = 0;
  const fake: FakeProvider = {
    getSnapshot() {
      if (fake.failNext === "get") {
        fake.failNext = undefined;
        throw new Error("boom");
      }
      return value;
    },
    subscribe(listener: () => void) {
      if (fake.failNext === "subscribe") {
        fake.failNext = undefined;
        throw new Error("boom");
      }
      subscribed++;
      listeners.add(listener);
      return () => {
        unsubscribed++;
        listeners.delete(listener);
      };
    },
    set(next: SessionServicesSnapshot | null) {
      value = next;
      for (const listener of [...listeners]) listener();
    },
    get subscribed() {
      return subscribed;
    },
    get unsubscribed() {
      return unsubscribed;
    },
  };
  return fake;
}

function base(s: ReturnType<typeof session>) {
  return { session: s, qualityConnection: s.qualityConnection, transportEpoch: s.transportEpoch };
}

test("composes independent power, surface, OCR and print providers concurrently", () => {
  const s = session();
  const b = base(s);
  const powerOwner = { stub: "owner" };
  const surface = { stub: "surface" };
  const ocr = { stub: "ocr" };
  const print = { stub: "print" };
  const composed = composeSessionServices(
    provider({ ...b, powerOwner } as never),
    provider({ ...b, surface } as never),
    provider({ ...b, ocr } as never),
    provider({ ...b, print } as never),
  );
  const snap = composed.getSnapshot();
  assert.ok(snap);
  assert.equal(snap.session, s);
  assert.equal(snap.powerOwner, powerOwner);
  assert.equal(snap.surface, surface);
  assert.equal(snap.ocr, ocr);
  assert.equal(snap.print, print);
  const selected = selectSessionServices(s, snap);
  assert.equal(selected, snap);
});

test("keeps stable snapshot identity until inputs change", () => {
  const s = session();
  const b = base(s);
  const ocr = provider({ ...b, ocr: { stub: "ocr" } } as never);
  const composed = composeSessionServices(ocr);
  const first = composed.getSnapshot();
  assert.equal(composed.getSnapshot(), first);
  ocr.getSnapshot(); // reads alone do not change identity
  assert.equal(composed.getSnapshot(), first);
  ocr.set({ ...b, ocr: { stub: "ocr-2" } } as never);
  const second = composed.getSnapshot();
  assert.notEqual(second, first);
  assert.equal((second as never as { ocr: unknown }).ocr, (ocr.getSnapshot() as never as { ocr: unknown }).ocr);
});

test("recomputes identity for a new source snapshot with the same print binding", () => {
  const s = session();
  const b = base(s);
  const print = { context: { label: "draft" } };
  const source = provider({ ...b, print } as never);
  const composed = composeSessionServices(source);
  const first = composed.getSnapshot();
  assert.ok(first);
  assert.equal(first.print, print);
  // Reading the same source snapshot again keeps stable identity.
  assert.equal(composed.getSnapshot(), first);

  // The same print binding with changed internal context is published in a new
  // immutable source snapshot object; output identity must change as well.
  print.context = { label: "final" };
  const nextSource = { ...b, print } as never;
  source.set(nextSource);
  const second = composed.getSnapshot();
  assert.ok(second);
  assert.notEqual(second, first);
  assert.equal(second.print, print);
  assert.equal(composed.getSnapshot(), second);
  assert.equal(composed.getSnapshot(), second);
});

test("invalidates and notifies subscribers when any provider changes", () => {
  const s = session();
  const b = base(s);
  const a = provider({ ...b, ocr: { stub: "ocr" } } as never);
  const c = provider({ ...b, print: { stub: "print" } } as never);
  const composed = composeSessionServices(a, c);
  let calls = 0;
  const stop = composed.subscribe(() => calls++);
  assert.equal(a.subscribed, 1);
  assert.equal(c.subscribed, 1);
  const first = composed.getSnapshot();
  a.set({ ...b, ocr: { stub: "ocr-2" } } as never);
  assert.equal(calls, 1);
  assert.notEqual(composed.getSnapshot(), first);
  c.set(null);
  assert.equal(calls, 2);
  assert.equal(composed.getSnapshot()?.print, undefined);
  stop();
  assert.equal(a.unsubscribed, 1);
  assert.equal(c.unsubscribed, 1);
  a.set(null);
  assert.equal(calls, 2);
});

test("teardown releases every provider subscription once", () => {
  const s = session();
  const b = base(s);
  const providers = [provider({ ...b } as never), provider({ ...b } as never), provider({ ...b } as never)];
  const composed = composeSessionServices(...providers);
  const stop1 = composed.subscribe(() => {});
  const stop2 = composed.subscribe(() => {});
  for (const p of providers) assert.equal(p.subscribed, 1);
  stop1();
  for (const p of providers) assert.equal(p.unsubscribed, 0);
  stop2();
  for (const p of providers) assert.equal(p.unsubscribed, 1);
  stop2();
  for (const p of providers) assert.equal(p.unsubscribed, 1);
});

test("fails closed on duplicate ownership", () => {
  const s = session();
  const b = base(s);
  const composed = composeSessionServices(
    provider({ ...b, ocr: { stub: "a" } } as never),
    provider({ ...b, ocr: { stub: "b" } } as never),
  );
  assert.equal(composed.getSnapshot(), null);
  const same = { stub: "same" };
  const twice = composeSessionServices(
    provider({ ...b, ocr: same } as never),
    provider({ ...b, ocr: same } as never),
  );
  assert.equal(twice.getSnapshot(), null);
});

test("fails closed on mixed session, epoch or connection", () => {
  const s1 = session();
  const s2 = session();
  assert.equal(
    composeSessionServices(
      provider({ ...base(s1), ocr: { stub: "a" } } as never),
      provider({ ...base(s2), print: { stub: "b" } } as never),
    ).getSnapshot(),
    null,
  );
  assert.equal(
    composeSessionServices(
      provider({ ...base(s1), ocr: { stub: "a" } } as never),
      provider({ ...base(s1), transportEpoch: 8 } as never),
    ).getSnapshot(),
    null,
  );
  assert.equal(
    composeSessionServices(
      provider({ ...base(s1), ocr: { stub: "a" } } as never),
      provider({ ...base(s1), qualityConnection: "conn-2" } as never),
    ).getSnapshot(),
    null,
  );
});

test("discards stale state when a replaced connection is rejected", () => {
  const s = session();
  const oldSnap = { ...base(s), ocr: { stub: "ocr" } } as never;
  const p = provider(oldSnap);
  const composed = composeSessionServices(p);
  const first = composed.getSnapshot();
  assert.ok(first);
  s.qualityConnection = "conn-2";
  s.transportEpoch = 8;
  assert.equal(selectSessionServices(s, first), null);
  assert.equal(composed.getSnapshot(), null);
  const next = { ...base(s), ocr: { stub: "ocr-new" } } as never;
  p.set(next);
  const second = composed.getSnapshot();
  assert.ok(second);
  assert.equal(selectSessionServices(s, second), second);
  assert.notEqual(second, first);
});

test("fails closed on provider exceptions and invalid snapshots", () => {
  const s = session();
  const b = base(s);
  const healthy = provider({ ...b, print: { stub: "print" } } as never);
  const flaky = provider({ ...b, ocr: { stub: "ocr" } } as never);
  const composed = composeSessionServices(healthy, flaky);
  assert.ok(composed.getSnapshot());
  flaky.failNext = "get";
  assert.equal(composed.getSnapshot(), null);
  assert.ok(composed.getSnapshot());

  const closed = session({ state: "closed" });
  const invalid = composeSessionServices(
    provider({ ...base(s), ocr: { stub: "ok" } } as never),
    provider({ ...base(closed), print: { stub: "stale" } } as never),
  );
  assert.equal(invalid.getSnapshot(), null);

  const throwingSubscribe = provider({ ...b } as never);
  throwingSubscribe.failNext = "subscribe";
  const subComposed = composeSessionServices(throwingSubscribe);
  assert.ok(subComposed.getSnapshot());
  const stop = subComposed.subscribe(() => {});
  assert.equal(subComposed.getSnapshot(), null);
  stop();
});
