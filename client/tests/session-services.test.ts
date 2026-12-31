import test from "node:test";
import assert from "node:assert/strict";
import { selectSessionServices } from "../src/lib/session-services.ts";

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

function snapshot(s: ReturnType<typeof session>, overrides: Record<string, unknown> = {}) {
  return {
    session: s,
    qualityConnection: s.qualityConnection,
    transportEpoch: s.transportEpoch,
    ...overrides,
  };
}

test("selects services for the exact live desktop session and connection", () => {
  const s = session();
  const supplied = { ...snapshot(s), ocr: { stub: "ocr" }, print: { stub: "print" }, powerOwner: { stub: "owner" } };
  const selected = selectSessionServices(s, supplied as never);
  assert.equal(selected, supplied);
  assert.equal(selected?.session, s);
});

test("rejects a snapshot for a different session object", () => {
  const s = session();
  const other = session();
  assert.equal(selectSessionServices(s, snapshot(other) as never), null);
});

test("rejects non-live and closed sessions", () => {
  for (const state of ["connecting", "closed", "failed", "reconnecting"]) {
    const s = session({ state });
    assert.equal(selectSessionServices(s, snapshot(s) as never), null);
  }
});

test("rejects non-desktop, view-only, pending, and locked sessions", () => {
  for (const overrides of [
    { kind: "terminal" },
    { mode: "application" },
    { viewOnly: true },
    { viewOnlyPending: true },
    { viewOnlyLocked: true },
  ]) {
    const s = session(overrides);
    assert.equal(selectSessionServices(s, snapshot(s) as never), null);
  }
});

test("rejects null connection or transport and stale captures", () => {
  const noConnection = session({ qualityConnection: null });
  assert.equal(selectSessionServices(noConnection, snapshot(noConnection) as never), null);

  const noEpoch = session({ transportEpoch: null });
  assert.equal(selectSessionServices(noEpoch, snapshot(noEpoch) as never), null);

  const s = session();
  assert.equal(selectSessionServices(s, { ...snapshot(s), qualityConnection: "conn-2" } as never), null);
  assert.equal(selectSessionServices(s, { ...snapshot(s), transportEpoch: 8 } as never), null);
  assert.equal(selectSessionServices(s, { ...snapshot(s), qualityConnection: null } as never), null);
  assert.equal(selectSessionServices(s, { ...snapshot(s), transportEpoch: undefined } as never), null);
});

test("rejects absent session or revoked snapshot", () => {
  const s = session();
  assert.equal(selectSessionServices(undefined, snapshot(s) as never), null);
  assert.equal(selectSessionServices(s, null), null);
});
