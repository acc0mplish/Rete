import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { FILE_ERRORS } from "../src/lib/file-protocol.ts";
import { createSessionFileDropBinding } from "../src/lib/session-file-drop-provider.ts";
import { createHostCaptureServices } from "../src/lib/session-capture-approval.ts";
import { composeSessionServices } from "../src/lib/session-services.ts";
import { createSessionWatermarkProvider } from "../src/lib/session-watermark-provider.ts";
import { createSessionOcrToolProvider } from "../src/lib/session-ocr-product.ts";
import { createSessionPrintToolProvider } from "../src/lib/session-print-product.ts";
import { createRemotePowerProvider } from "../src/lib/remote-power-provider.ts";
import { installSessionToolHost } from "../src/lib/session-tool-host.ts";
import { bindScreenOcr } from "../src/lib/screen-ocr.ts";
import { createPrintQueue, type PrintContext } from "../src/lib/session-print.ts";
import type { OcrView } from "../src/lib/ocr-result.ts";

const consoleSource = readFileSync(new URL("../src/lib/console.ts", import.meta.url), "utf8")
  .replace(/^import[\s\S]*?from "[^"]+";\r?\n/gm, "");
const consoleScript = stripTypeScriptTypes(consoleSource)
  .replace(/\bexport\s+/g, "")
  .replace(/import\.meta\.env\.DEV/g, "false")
  .replace(/import\.meta\.env\.RETE_REGION_CAPTURE_INCLUDED/g, "false")
  .replace(/import\.meta\.env\.VITE_RETE_SCREEN_OCR/g, '"1"')
  .replace(/import\.meta\.env\.VITE_RETE_LOCAL_PRINT/g, '"1"');
const ConsoleLink = vm.runInNewContext(consoleScript + "\nConsoleLink", {
  FILE_ERRORS,
  DOMException,
  crypto,
  createSessionFileDropBinding,
  createHostCaptureServices,
  composeSessionServices,
  createSessionWatermarkProvider,
  createSessionOcrToolProvider,
  createSessionPrintToolProvider,
  createRemotePowerProvider,
});

function makeHarness() {
  const listeners = new Set<() => void>();
  const doc = Object.assign(new EventTarget(), { hidden: false, defaultView: new EventTarget() });
  const pixels = new Uint8ClampedArray(8 * 4 * 4).fill(40);
  const reads: number[][] = [];
  const canvas = {
    width: 8,
    height: 4,
    ownerDocument: doc,
    getContext: () => ({
      getImageData(x: number, y: number, width: number, height: number) {
        reads.push([x, y, width, height]);
        return { data: pixels.slice(0, width * height * 4), width, height };
      },
    }),
  };
  const display = { index: 0 };
  const screen = {};
  const epoch = {};
  const session: Record<string, unknown> = {
    id: "s1",
    sid: 7,
    kind: "desktop",
    state: "live",
    mode: "desktop",
    viewOnly: false,
    viewOnlyPending: false,
    viewOnlyLocked: false,
    closedReason: null,
    privacyWanted: false,
    screen,
    captureCanvas: canvas,
    displays: [display],
    currentDisplay: 0,
    shown: [0],
    surfaceEpoch: epoch,
    qualityConnection: 3,
    transportEpoch: 2,
    captureApproval: null,
    fileTransfer: null,
    stats: { direct: true },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit() {
      for (const listener of [...listeners]) listener();
    },
    listenerCount: () => listeners.size,
  };
  const channel = { sid: 7 };
  const link = Object.assign(Object.create(ConsoleLink.prototype), {
    kind: "web",
    connected: true,
    disposed: false,
    chans: new Map([[1, channel]]),
    local: [],
  });
  const context: PrintContext = {
    syntheticPeers: true,
    scope: { sessionId: "s1", localPeerId: "controller", remotePeerId: "host", connectionEpoch: 1 },
    gates: {
      includedInBuild: true, enabled: true, organizationAllows: true, entitled: true,
      localSupportsPrint: true, remoteSupportsPrint: true,
    },
  };
  let printContext: PrintContext | null = null;
  const pdf = new TextEncoder().encode("%PDF-1.7\nwired product fixture\n%%EOF\n");
  const outputs: Uint8Array[] = [];
  const detections: number[] = [];
  const cleanupHost = installSessionToolHost({
    ocr: () => ({
      detector: {
        async detect(image: ImageData) {
          detections.push(image.width * image.height);
          return [{ rawValue: "wired product text" }];
        },
      },
    }),
    print: () => ({
      authority: () => printContext,
      transport: async (request: { id: number; scope: unknown }) => ({ request, pdf }),
      output: (bytes: Uint8Array) => {
        outputs.push(bytes.slice());
        return undefined;
      },
    }),
  });
  return {
    session, link, canvas, reads, docs: doc, context, pdf, outputs, detections, epoch, display, screen,
    setPrintContext(next: PrintContext | null) { printContext = next; },
    cleanupHost,
  };
}

test("ConsoleLink.sessionProviders wires approved OCR and print into one services snapshot", async () => {
  const h = makeHarness();
  try {
    const providers = h.link.sessionProviders(h.session);
    assert.ok(providers);
    assert.ok(providers.services);
    let snapshot = providers.services.getSnapshot();
    assert.ok(snapshot);
    assert.equal(snapshot.ocr, undefined);
    assert.equal(snapshot.print, undefined);

    h.setPrintContext(h.context);
    h.session.emit();
    snapshot = providers.services.getSnapshot();
    assert.ok(snapshot?.print);
    assert.equal(snapshot.ocr, undefined);

    h.session.captureApproval = Object.freeze({ display: 0, surface: 5, grant: 1, surfaceEpoch: h.epoch });
    h.session.emit();
    snapshot = providers.services.getSnapshot();
    assert.ok(snapshot?.ocr);
    assert.ok(snapshot?.print);
    assert.equal(snapshot.ocr.scope.sessionId, "s1");
    assert.ok(snapshot.ocr.scope.surfaceId.startsWith("host:0:5"));
    assert.equal(h.reads.length, 0, "approval does not read pixels");
    const views: OcrView[] = [];
    const ocr = bindScreenOcr(snapshot.ocr, (view) => views.push(view));
    ocr.setOptIn(true);
    assert.equal(await ocr.recognize({ x: 1, y: 1, width: 4, height: 2 }), "recognized");
    assert.equal(views.at(-1)?.text, "wired product text");
    assert.deepEqual(h.reads, [[1, 1, 4, 2]]);
    assert.deepEqual(h.detections, [8]);
    ocr.dispose();

    const printBinding = snapshot.print;
    assert.ok(printBinding.sink);
    const queue = createPrintQueue(printBinding.sink);
    queue.update(printBinding.context);
    const ready = await queue.enqueue(h.context.scope, true, printBinding.load);
    assert.equal(ready.status, "ready");
    assert.equal(h.outputs.length, 0);
    assert.equal(queue.approve(h.context.scope, ready.jobId, true).status, "released");
    assert.equal(h.outputs.length, 1);
    assert.deepEqual(h.outputs[0], h.pdf);

    h.setPrintContext(null);
    h.session.emit();
    snapshot = providers.services.getSnapshot();
    assert.equal(snapshot?.print, undefined);
    assert.ok(snapshot?.ocr);

    h.session.captureApproval = null;
    h.session.emit();
    snapshot = providers.services.getSnapshot();
    assert.equal(snapshot?.ocr, undefined);
    providers.dispose?.();
    assert.equal(h.session.listenerCount(), 0);
  } finally {
    h.cleanupHost();
  }
});
