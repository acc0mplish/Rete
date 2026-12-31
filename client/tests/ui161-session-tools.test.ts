import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { sessionOcrBindingFor, sessionOcrEntryVisible, type SessionOcrBinding } from "../src/components/ScreenOcrSession.ts";
import { sessionPrintEntryVisible, sessionToolProfileSupported } from "../src/lib/session-print-session.ts";

const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

test("OCR and print product entries follow supported profiles independently of each other", () => {
  for (const profile of ["full", "controller"]) {
    assert.equal(sessionToolProfileSupported(profile), true, profile);
    assert.equal(sessionOcrEntryVisible(true, profile), true, profile);
    assert.equal(sessionPrintEntryVisible(true, profile), true, profile);
  }
  for (const profile of ["agent", "relay", "web-console", "bogus"]) {
    assert.equal(sessionToolProfileSupported(profile), false, profile);
    assert.equal(sessionOcrEntryVisible(true, profile), false, profile);
    assert.equal(sessionPrintEntryVisible(true, profile), false, profile);
  }
  for (const profile of ["full", "controller", "agent"]) {
    assert.equal(sessionOcrEntryVisible(false, profile), false, profile);
    assert.equal(sessionPrintEntryVisible(false, profile), false, profile);
  }
});

test("OCR binding requires the exact session scope and live screen inputs", () => {
  const capability = {} as SessionOcrBinding["capability"];
  const profile = { current: () => undefined, subscribe: () => () => {} };
  const recognizer = { recognize: async () => "" };
  const base: SessionOcrBinding = {
    scope: { sessionId: "session-a", surfaceId: "surface", grantId: "grant" },
    capability, profile, recognizer,
  };
  assert.equal(sessionOcrBindingFor(base, "session-a"), base);
  assert.equal(sessionOcrBindingFor(base, "session-b"), undefined);
  assert.equal(sessionOcrBindingFor(undefined, "session-a"), undefined);
  assert.equal(sessionOcrBindingFor({ ...base, scope: { ...base.scope, sessionId: "" } }, "session-a"), undefined);
  assert.equal(sessionOcrBindingFor({ ...base, scope: { ...base.scope, surfaceId: "" } }, "session-a"), undefined);
  assert.equal(sessionOcrBindingFor({ ...base, scope: { ...base.scope, grantId: "" } }, "session-a"), undefined);
  assert.equal(sessionOcrBindingFor({ ...base, capability: undefined as never }, "session-a"), undefined);
  assert.equal(sessionOcrBindingFor({ ...base, recognizer: undefined as never }, "session-a"), undefined);
});

test("SessionView wires current session providers and separate OCR/print tool entries", () => {
  const view = source("components/SessionView.tsx");
  assert.match(view, /type SessionSurfaceProps = \{[\s\S]{0,300}minimapApproval\?: MinimapApprovalProvider;[\s\S]{0,120}regionCapture\?: RegionCaptureProvider;/);
  assert.match(view, /<CanvasHost s=\{s\} interactive=\{live\} minimapApproval=\{minimapApproval \?\? liveSurface\?\.minimap\} regionCapture=\{regionCapture \?\? liveSurface\?\.region\} \/>/);
  assert.match(view, /<ViewportMinimap key=\{`\$\{providerInstanceKey\(minimapApproval\)\}:\$\{screenInstanceKey\(s\.screen\)\}`\} hostRef=\{ref\} s=\{s\} minimapApproval=\{minimapApproval\} \/>/);
  assert.match(view, /<Capture key=\{`\$\{providerInstanceKey\(regionCapture\)\}:\$\{screenInstanceKey\(s\.screen\)\}`\} session=\{s\} hostRef=\{ref\} provider=\{regionCapture\} \/>/);
  assert.match(view, /const ScreenOcrTool = loadOcrEntry && lazy\(loadOcrEntry\);/);
  assert.match(view, /const SessionPrintTool = loadSessionPrint && lazy\(loadSessionPrint\);/);
  assert.match(view, /const ocrToolAvailable = sessionOcrEntryVisible\(!!loadOcrEntry, BUILD_PROFILE\);/);
  assert.match(view, /const printToolAvailable = sessionPrintEntryVisible\(!!loadSessionPrint, BUILD_PROFILE\);/);
  assert.match(view, /const ocrKey = `\$\{toolKey\}\\u0000\$\{screenInstanceKey\(s\.surfaceEpoch\)\}`;/);
  assert.match(view, /<ScreenOcrTool key=\{ocrKey\} \{\.\.\.ocrBinding\} lang=\{lang\} \/>/);
  assert.match(view, /const ocrBinding = sessionOcrBindingFor\(ocr \?\? \(liveSurface \? matchedServices\?\.ocr : undefined\), s\.id\);/);
  assert.match(view, /<SessionPrintTool key=\{toolKey\} lang=\{lang\} context=\{print\.context\} load=\{print\.load\} sink=\{print\.sink\} \/>/);
  assert.match(view, /if \(!live && \(menu === "ocr" \|\| menu === "print"\)\) setMenu\(null\);/);
  assert.doesNotMatch(view, /createSyntheticCaptureCapability|createMinimapApproval\(/, "SessionView must not fabricate approvals");
});
