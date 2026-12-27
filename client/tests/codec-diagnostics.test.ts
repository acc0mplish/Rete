import assert from "node:assert/strict";
import { test } from "node:test";
import { codecDiagnostics } from "../src/lib/codec-diagnostics.ts";

test("reports both sides independently in codec choice order", () => {
  assert.deepEqual(codecDiagnostics(["av1High", "h265", "av1"], ["riv", "av1High", "h265"]), [
    { codec: "av1", local: true, remote: false, selectable: false },
    { codec: "h265", local: true, remote: true, selectable: true },
    { codec: "h264", local: false, remote: false, selectable: false },
    { codec: "av1High", local: true, remote: true, selectable: true },
    { codec: "riv", local: false, remote: true, selectable: false },
  ]);
});

test("an unreported host allows local regular codecs but requires confirmation for manual codecs", () => {
  assert.deepEqual(codecDiagnostics(["av1", "h265", "h264", "av1High", "riv"]), [
    { codec: "av1", local: true, remote: null, selectable: true },
    { codec: "h265", local: true, remote: null, selectable: true },
    { codec: "h264", local: true, remote: null, selectable: true },
    { codec: "av1High", local: true, remote: null, selectable: false },
    { codec: "riv", local: true, remote: null, selectable: false },
  ]);
});

test("an empty host report lists no supported codecs", () => {
  assert.deepEqual(codecDiagnostics(["av1", "riv"], []), [
    { codec: "av1", local: true, remote: false, selectable: false },
    { codec: "h265", local: false, remote: false, selectable: false },
    { codec: "h264", local: false, remote: false, selectable: false },
    { codec: "av1High", local: false, remote: false, selectable: false },
    { codec: "riv", local: true, remote: false, selectable: false },
  ]);
});
