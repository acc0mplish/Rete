import "../../src/styles.css";
import "../../src/components/management/klic.css";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { RolloutPreview } from "../../src/components/management/RolloutPreview.tsx";

const receivedAt = "2026-12-27T00:31:00.000Z";
const original = {
  scopeRevision: "fixture-scope",
  asOf: "2026-12-27T00:30:00.000Z",
  items: ["fixture-recovered", "fixture-replaced", "fixture-space"].map(id => ({
    id, generation: 1, os: "unknown", status: "never", preflight: null,
    versionEvidence: { source: "unreported", version: null, target: null, state: "unknown", receivedAt: null },
  })),
};
const refreshed = {
  ...original,
  asOf: "2026-12-27T00:32:00.000Z",
  items: original.items.map(({ id }, index) => {
    const space = index === 2 ? "insufficient" : "enough";
    return {
      id, generation: index === 1 ? 2 : 1, os: "macos", status: space,
      preflight: { arch: "arm64", requiredMiB: 256, space, receivedAt, screen: "granted", input: "granted" },
      versionEvidence: { source: "desktop", version: "1.0.0", target: "2.0.0", state: "below", receivedAt },
    };
  }),
};

const targets = original.items.map(({ id }, index) => ({ id, editVersion: String(index + 1).repeat(64) }));
const snapshot = () => JSON.stringify({ original, targets, refreshed });
const baseline = snapshot();
const root = createRoot(document.getElementById("root"));
const reads = [];
const unexpected = [];
let stale = 0;
const inventory = new Proxy(Object.freeze({
  previewPreflight(body, { scopeRevision, includeVersionEvidence, staleOnIdentityMismatch, signal }) {
    return new Promise(resolve => {
      reads.push({ body: structuredClone(body), scopeRevision, includeVersionEvidence, staleOnIdentityMismatch,
        signal, resolve });
    });
  },
}), {
  get(target, key, receiver) {
    if (key !== "previewPreflight") unexpected.push(String(key));
    return Reflect.get(target, key, receiver);
  },
});
const recheck = {
  inventory, targets,
  onAccessError: error => unexpected.push(error),
  onStale() {
    stale++;
    root.render(null);
  },
};
function repeat(minute, input) {
  const data = structuredClone(refreshed);
  data.asOf = "2026-12-27T00:33:00.000Z";
  const at = `2026-12-27T00:${minute}:00.000Z`;
  for (const item of data.items.slice(0, 2)) {
    item.generation = 1;
    item.preflight.receivedAt = item.versionEvidence.receivedAt = at;
    item.preflight.input = input;
  }
  return { ok: true, data };
}

const outcomes = {
  ready: { ok: true, data: refreshed },
  denied: repeat(32, "denied"),
  older: repeat(31, "granted"),
  newer: repeat(33, "granted"),
  failed: { ok: false, error: { status: 503, code: "unavailable" } },
  stale: { ok: true, data: { ...refreshed, scopeRevision: "replacement-scope" } },
};

async function flush(callback) {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(callback);
  } finally {
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
}

export function render() {
  return flush(() => root.render(createElement(RolloutPreview, { page: original, recheck })));
}

export function settle(index, outcome) {
  return flush(() => reads[index].resolve(structuredClone(outcomes[outcome])));
}

export function evidence() {
  return {
    reads: reads.map(({ signal, resolve, ...request }) => ({ ...request, aborted: signal.aborted })),
    unexpected, stale, changed: snapshot() !== baseline,
  };
}

export async function checkReopenedHistory() {
  const find = id => document.querySelector(`[data-testid="${id}"]`);
  const click = id => flush(() => find(id).click());
  const select = (id, value) => flush(() => {
    const control = find(id);
    control.value = value;
    control.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const query = async () => {
    const page = repeat(30, "granted").data;
    page.asOf = original.asOf;
    page.items[2].preflight.receivedAt = page.items[2].versionEvidence.receivedAt = page.asOf;
    await flush(() => root.render(createElement(RolloutPreview, { page, recheck })));
    await click("rollout-toggle");
  };
  const read = async response => {
    await click("rollout-recheck");
    await flush(() => reads.at(-1).resolve(response));
  };
  const reopen = async () => {
    await click("rollout-toggle");
    await click("rollout-toggle");
  };
  const requireText = (node, text) => {
    if (!node?.textContent.includes(text)) throw new Error(`Expected ${text} in ${node?.textContent}`);
  };
  const pilot = () => find("rollout-followup").querySelector('[data-device-id="fixture-recovered"]');
  const spaceRow = () => find("install-readiness").querySelector('[data-device-id="fixture-space"]');
  const rejectSpace = () => {
    requireText(spaceRow(), "같은 등록 세대의 보고 확인 불가");
    if (spaceRow().querySelector("ol")) throw new Error("Obsolete space action returned");
  };
  await query();
  await read(outcomes.failed);
  requireText(spaceRow(), "여유 공간");
  const missing = repeat(33, "granted");
  const absent = missing.data.items[2];
  absent.status = "missing";
  absent.preflight = null;
  absent.versionEvidence.receivedAt = missing.data.asOf;
  await read(missing);
  requireText(spaceRow(), "보고 수집 상태");
  await reopen();
  rejectSpace();
  await click("rollout-recheck");
  rejectSpace();
  await flush(() => reads.at(-1).resolve(outcomes.failed));
  rejectSpace();
  await read(repeat(32, "granted"));
  rejectSpace();
  await query();
  const first = repeat(32, "granted");
  first.data.items[1].generation = 2;
  await read(first);
  requireText(pilot(), "목표 미달");
  requireText(find("rollout-followup").querySelector('[data-device-id="fixture-replaced"]'), "기준 변경");
  await reopen();
  const older = repeat(31, "granted");
  older.data.items[0].preflight.arch = "x64";
  await read(older);
  requireText(find("rollout-followup"), "확인 불가 2대");
  await reopen();
  const conflict = repeat(32, "granted");
  const item = conflict.data.items[0];
  item.status = item.preflight.space = "insufficient";
  await read(conflict);
  await select("rollout-followup-filter", "unverified");
  requireText(find("rollout-action-summary"), "보고 근거 2대 · 설치 공간 0대");
  requireText(pilot(), "보고 근거");
  await select("rollout-action-filter", "space");
  if (find("rollout-followup-row")) throw new Error("Rejected space report matched filter");
  await reopen();
  requireText(find("install-readiness").querySelector('[data-device-id="fixture-recovered"]'), "확인 불가");
  await read(repeat(32, "granted"));
  requireText(pilot(), "보고 근거");
  const fresh = repeat(33, "granted");
  fresh.data.items[0].preflight.arch = "x64";
  await read(fresh);
  requireText(pilot(), "기준 변경");
  await query();
  await read(repeat(32, "granted"));
  requireText(find("rollout-followup"), "목표 미달 2대");
}
