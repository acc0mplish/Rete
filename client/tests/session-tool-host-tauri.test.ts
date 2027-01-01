import assert from "node:assert/strict";
import test from "node:test";
import {
  createTesseractRunner,
  installProductSessionToolHost,
} from "../src/lib/session-tool-host-tauri.ts";
import { createLocalTesseractDetector } from "../src/lib/local-tesseract-detector.ts";
import { createSessionPrintToolProvider } from "../src/lib/session-print-product.ts";
import { createPrintQueue } from "../src/lib/session-print.ts";
import { getSessionOcrHost, getSessionPrintHost } from "../src/lib/session-tool-host.ts";

type Call = { command: string; args?: Record<string, unknown> };

function liveSession() {
  return {
    id: "session-1",
    hostKey: "host-key",
    kind: "desktop",
    state: "live",
    mode: "desktop",
    viewOnly: false,
    viewOnlyPending: false,
    viewOnlyLocked: false,
    closedReason: null,
    qualityConnection: 3,
    transportEpoch: 2,
    subscribe: () => () => {},
  };
}

function fakeImage() {
  return {
    width: 2,
    height: 1,
    data: new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255]),
  } as unknown as ImageData;
}

test("Tesseract runner bridges one validated invocation through Tauri invoke", async () => {
  const calls: Call[] = [];
  const runner = createTesseractRunner(async (command, args) => {
    calls.push({ command, args });
    return "recognized\n";
  });
  const output = await runner({
    executable: "/usr/bin/tesseract",
    args: ["stdin", "stdout", "-l", "eng", "--psm", "6"],
    input: new Uint8Array([1, 2, 3]),
  });
  assert.equal(output, "recognized\n");
  assert.deepEqual(calls, [{
    command: "session_ocr_run",
    args: {
      executable: "/usr/bin/tesseract",
      args: ["stdin", "stdout", "-l", "eng", "--psm", "6"],
      input: [1, 2, 3],
    },
  }]);

  await assert.rejects(
    createTesseractRunner(async () => 42)({
      executable: "/usr/bin/tesseract",
      args: ["stdin", "stdout", "-l", "eng", "--psm", "6"],
      input: new Uint8Array([1]),
    }),
    /Tesseract OCR failed/,
  );
  await assert.rejects(
    createTesseractRunner(async () => { throw new Error("failed"); })({
      executable: "/usr/bin/tesseract",
      args: ["stdin", "stdout", "-l", "eng", "--psm", "6"],
      input: new Uint8Array([1]),
    }),
    /Tesseract OCR failed/,
  );
});

test("Tesseract runner rejects on abort and ignores the late invoke result", async () => {
  const pending = Promise.withResolvers<string>();
  const controller = new AbortController();
  const runner = createTesseractRunner(() => pending.promise);
  const operation = runner({
    executable: "/usr/bin/tesseract",
    args: ["stdin", "stdout", "-l", "eng", "--psm", "6"],
    input: new Uint8Array([1]),
    signal: controller.signal,
  });
  await Promise.resolve();
  controller.abort();
  await assert.rejects(operation, (error: unknown) => (error as Error)?.name === "AbortError");
  pending.resolve("late");
});

test("product host installs OCR and print bridge only inside Tauri", async () => {
  const calls: Call[] = [];
  const noop = await installProductSessionToolHost({
    tauri: false,
    invoke: async (command, args) => { calls.push({ command, args }); return null; },
  });
  noop();
  assert.deepEqual(calls, []);

  const cleanup = await installProductSessionToolHost({
    tauri: true,
    invoke: async (command, args) => {
      calls.push({ command, args });
      if (command === "session_ocr_config") {
        return { executable: "/opt/homebrew/bin/tesseract", language: "kor+eng" };
      }
      if (command === "session_ocr_run") return "wired text\n";
      return undefined;
    },
  });
  try {
    assert.equal(calls[0]?.command, "session_ocr_config");
    const session = liveSession();
    const ocrHost = getSessionOcrHost(session);
    assert.equal(ocrHost?.tesseract?.executable, "/opt/homebrew/bin/tesseract");
    assert.equal(ocrHost?.tesseract?.language, "kor+eng");
    assert.equal(typeof ocrHost?.tesseract?.run, "function");
    const detector = createLocalTesseractDetector(ocrHost!.tesseract!);
    const lines = await detector.detect(fakeImage());
    assert.deepEqual(lines, [{ rawValue: "wired text" }]);
    const runCall = calls.find((call) => call.command === "session_ocr_run");
    assert.ok(runCall);
    assert.deepEqual(runCall?.args?.args, ["stdin", "stdout", "-l", "kor+eng", "--psm", "6"]);
    assert.ok(Array.isArray(runCall?.args?.input));
    assert.equal((runCall?.args?.input as number[])[0], 80);

    const printHost = getSessionPrintHost(session);
    assert.ok(printHost);
    assert.equal(typeof printHost?.transport, "function");
    const context = printHost!.authority!();
    assert.equal(context?.scope.sessionId, "session-1");
    assert.equal(context?.scope.localPeerId, "local:session-1");
    assert.equal(context?.scope.remotePeerId, "remote:host-key");
    assert.equal(context?.scope.connectionEpoch, 2);
    assert.equal(context?.gates.entitled, true);
  } finally {
    cleanup();
  }
});

test("print host transports a chosen PDF, fails closed on cancel, and prints only after approval", async () => {
  const calls: Call[] = [];
  let pick: Uint8Array | null = new TextEncoder().encode("%PDF-1.7\nproduct\n%%EOF\n");
  let picks = 0;
  const cleanup = await installProductSessionToolHost({
    tauri: true,
    invoke: async (command, args) => { calls.push({ command, args }); return undefined; },
    pickPdf: async (signal) => {
      assert.equal(signal.aborted, false);
      picks++;
      return pick;
    },
  });
  try {
    const session = liveSession();
    const provider = createSessionPrintToolProvider({ session });
    const binding = provider.getSnapshot()?.print;
    assert.ok(binding);
    const queue = createPrintQueue(binding.sink);
    queue.update(binding.context);
    const scope = binding.context!.scope;
    const ready = await queue.enqueue(scope, true, binding.load);
    assert.equal(ready.status, "ready");
    assert.equal(picks, 1);
    assert.equal(calls.some((call) => call.command === "session_print_pdf"), false);
    assert.equal(queue.approve(scope, ready.jobId!, true).status, "released");
    await Promise.resolve();
    await Promise.resolve();
    const printCall = calls.find((call) => call.command === "session_print_pdf");
    assert.ok(printCall);
    assert.deepEqual(
      printCall?.args?.pdf,
      Array.from(new TextEncoder().encode("%PDF-1.7\nproduct\n%%EOF\n")),
    );

    pick = null;
    const cancelled = await queue.enqueue(scope, true, binding.load);
    assert.equal(cancelled.status, "missing-content");
    assert.equal(picks, 2);
    assert.equal(calls.filter((call) => call.command === "session_print_pdf").length, 1);

    const other = { ...liveSession(), viewOnly: true };
    const otherProvider = createSessionPrintToolProvider({ session: other });
    assert.equal(otherProvider.getSnapshot()?.print, undefined);
    provider.dispose();
    otherProvider.dispose();
  } finally {
    cleanup();
  }
});

test("OCR config failures keep OCR unavailable while print still installs", async () => {
  const cleanup = await installProductSessionToolHost({
    tauri: true,
    invoke: async (command) => {
      if (command === "session_ocr_config") throw new Error("unavailable");
      return undefined;
    },
    pickPdf: async () => null,
  });
  try {
    const session = liveSession();
    assert.equal(getSessionOcrHost(session), undefined);
    assert.ok(getSessionPrintHost(session)?.authority);
  } finally {
    cleanup();
  }
});
