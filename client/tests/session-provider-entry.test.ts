import assert from "node:assert/strict";
import test from "node:test";
import {
  bindConnectedProviders,
  installSessionProviderRegistration,
} from "../src/lib/session-provider-entry.ts";

type Session = Record<string, unknown>;
type Providers = Record<string, unknown>;

function bind(session: unknown, link: unknown): unknown {
  return (bindConnectedProviders as (s: unknown, l: unknown) => unknown)(session, link);
}

function install(register: unknown): unknown {
  return (installSessionProviderRegistration as (r: unknown) => unknown)(register);
}

function makeSession(overrides: Session = {}): Session {
  return {
    id: "sid-1",
    sid: "sid-1",
    kind: "desktop",
    state: "live",
    mode: "desktop",
    viewOnly: false,
    viewOnlyLocked: false,
    viewOnlyPending: false,
    qualityConnection: { id: "conn-1" },
    transportEpoch: 4,
    ...overrides,
  };
}

function makeRegister() {
  const calls: { session: Session; providers: Providers }[] = [];
  let offCalls = 0;
  return {
    register(session: Session, providers: Providers) {
      calls.push({ session, providers });
      return () => {
        offCalls += 1;
        (providers.dispose as (() => void) | undefined)?.();
      };
    },
    calls,
    offCalls: () => offCalls,
  };
}

function makeSource(includeFileDrop = true) {
  const services = { kind: "services" };
  const fileDrop = { kind: "fileDrop" };
  let disposeCalls = 0;
  return {
    services,
    fileDrop,
    make(): Providers {
      const source: Providers = {
        services,
        dispose() {
          disposeCalls += 1;
        },
      };
      if (includeFileDrop) source.fileDrop = fileDrop;
      return source;
    },
    disposeCalls: () => disposeCalls,
  };
}

function makeLink(factory: (session: Session) => unknown) {
  let sourceCalls = 0;
  return {
    trusted: true,
    sessionProviders(session: Session) {
      sourceCalls += 1;
      return factory(session);
    },
    sourceCalls: () => sourceCalls,
  };
}

test("bind fails closed when no registration is installed", () => {
  const source = makeSource();
  const result = bind(makeSession(), makeLink(() => source.make()));
  assert.equal(Boolean(result), false);
  assert.equal(source.disposeCalls(), 0);
});

test("installed registration receives providers synchronously and uninstall revokes binding", () => {
  const rec = makeRegister();
  const uninstall = install(rec.register);
  assert.equal(typeof uninstall, "function");
  try {
    const source = makeSource();
    const session = makeSession();
    const link = makeLink(() => source.make());
    const result = bind(session, link);
    assert.equal(rec.calls.length, 1);
    assert.equal(rec.calls[0]!.session, session);
    assert.equal(rec.calls[0]!.providers.services, source.services);
    assert.equal(rec.calls[0]!.providers.fileDrop, source.fileDrop);
    assert.equal(link.sourceCalls(), 1);

    const stop = result as () => void;
    assert.equal(typeof stop, "function");
    stop();
    assert.equal(rec.offCalls(), 1);
    assert.equal(source.disposeCalls(), 1);

    (uninstall as () => void)();
    const revoked = makeSource();
    bind(makeSession(), makeLink(() => revoked.make()));
    assert.equal(rec.calls.length, 1);
  } finally {
    try {
      (uninstall as () => void)();
    } catch {
      // Uninstall may already have run; cleanup must not mask assertions.
    }
  }
});

test("missing or revoked provider source fails closed without registering", () => {
  const rec = makeRegister();
  const uninstall = install(rec.register);
  try {
    const links: unknown[] = [
      {},
      { sessionProviders: undefined },
      { trusted: true, sessionProviders: () => null },
      { trusted: true, sessionProviders: () => undefined },
    ];
    for (const link of links) {
      assert.equal(Boolean(bind(makeSession(), link)), false);
    }
    assert.equal(rec.calls.length, 0);
  } finally {
    (uninstall as () => void)();
  }
});

test("requires live desktop session, nonnull sid, connection, epoch, non-view-only and open state", () => {
  const rec = makeRegister();
  const uninstall = install(rec.register);
  try {
    const invalid: Session[] = [
      makeSession({ state: "connecting" }),
      makeSession({ state: "closed" }),
      makeSession({ mode: "browser" }),
      makeSession({ kind: "web" }),
      makeSession({ id: null, sid: null }),
      makeSession({ id: undefined, sid: undefined }),
      makeSession({ qualityConnection: null }),
      makeSession({ transportEpoch: null }),
      makeSession({ viewOnly: true }),
      makeSession({ viewOnlyLocked: true }),
      makeSession({ viewOnlyPending: true }),
      makeSession({ closedReason: "host-closed" }),
    ];
    for (const session of invalid) {
      const source = makeSource();
      const result = bind(session, makeLink(() => source.make()));
      assert.equal(Boolean(result), false);
    }
    assert.equal(rec.calls.length, 0);
  } finally {
    (uninstall as () => void)();
  }
});

test("binds without optional fileDrop", () => {
  const rec = makeRegister();
  const uninstall = install(rec.register);
  try {
    const source = makeSource(false);
    const result = bind(makeSession(), makeLink(() => source.make()));
    assert.equal(rec.calls.length, 1);
    assert.equal(rec.calls[0]!.providers.services, source.services);
    assert.equal(rec.calls[0]!.providers.fileDrop, undefined);

    const stop = result as () => void;
    assert.equal(typeof stop, "function");
    stop();
    assert.equal(rec.offCalls(), 1);
    assert.equal(source.disposeCalls(), 1);
  } finally {
    (uninstall as () => void)();
  }
});

test("disposes provider source when sid changes inside the source factory", () => {
  const rec = makeRegister();
  const uninstall = install(rec.register);
  try {
    const source = makeSource();
    const session = makeSession();
    const link = {
      trusted: true,
      sessionProviders(target: Session) {
        target.id = "sid-2";
        target.sid = "sid-2";
        return source.make();
      },
    };
    const result = bind(session, link);
    assert.equal(source.disposeCalls(), 1);
    assert.equal(Boolean(result), false);
    assert.equal(rec.calls.length, 0);
  } finally {
    (uninstall as () => void)();
  }
});

test("throwing provider source fails closed", () => {
  const rec = makeRegister();
  const uninstall = install(rec.register);
  try {
    const result = bind(makeSession(), {
      trusted: true,
      sessionProviders() {
        throw new Error("source revoked");
      },
    });
    assert.equal(Boolean(result), false);
    assert.equal(rec.calls.length, 0);
  } finally {
    (uninstall as () => void)();
  }
});
