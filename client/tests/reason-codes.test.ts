// M0-25: UI lookup table for all 14 reason codes, compared with the core enum.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  REASON_CODES,
  REASON_CODE_NAMES,
  REASON_DISPLAY_ORDER,
  reasonAction,
  reasonEntry,
  reasonEntryForWire,
  reasonLabel,
  reasonText,
  selectDisplayReason,
} from "../src/lib/reason-codes.ts";
import { moduleMsgKeys } from "../src/lib/module-i18n.ts";
import { moduleStrings } from "../src/locales/en.ts";
import { koModuleStrings } from "../src/locales/ko.ts";

const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(clientDir, "..");
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff]/;

function snake(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

function parseCoreReason(): {
  variants: Map<string, { wire: number; snake: string }>;
  displayOrder: string[];
  displayPriority: Map<string, number>;
  displayed: Map<string, boolean>;
} {
  const src = fs.readFileSync(path.join(repoRoot, "crates/airhand-module/src/reason.rs"), "utf8");
  const variants = new Map<string, { wire: number; snake: string }>();
  const enumBody = src.split("pub enum ReasonCode {")[1]?.split("\n}")[0];
  assert.ok(enumBody, "ReasonCode enum not found");
  const names: Record<string, string> = {};
  for (const match of src.matchAll(/ReasonCode::(\w+)\s*=>\s*"([a-z_]+)",/g)) {
    names[match[1]] = match[2];
  }
  for (const match of enumBody.matchAll(/^\s{4}([A-Z]\w*)\s*=\s*(\d+),/gm)) {
    const variant = match[1];
    const code = names[variant] ?? snake(variant);
    variants.set(code, { wire: Number(match[2]), snake: code });
  }

  const orderBody = src.split("pub const DISPLAY_ORDER: [ReasonCode; 12] = [")[1]?.split("];")[0];
  assert.ok(orderBody, "DISPLAY_ORDER not found");
  const displayOrder = [...orderBody.matchAll(/ReasonCode::(\w+)/g)].map((m) => names[m[1]] ?? snake(m[1]));

  const priorityBody = src.split("pub const fn display_priority(self) -> u8 {")[1]?.split("\n    }")[0];
  assert.ok(priorityBody, "display_priority not found");
  const displayPriority = new Map<string, number>();
  for (const line of priorityBody.split("\n")) {
    const match = line.match(/^\s+((?:ReasonCode::\w+(?:\s*\|\s*)?)+)\s*=>\s*(\d+),/);
    if (!match) continue;
    for (const arm of match[1].matchAll(/ReasonCode::(\w+)/g)) {
      displayPriority.set(names[arm[1]] ?? snake(arm[1]), Number(match[2]));
    }
  }

  const displayedBody = src.split("pub const fn is_displayed(self) -> bool {")[1]?.split("\n    }")[0];
  assert.ok(displayedBody, "is_displayed not found");
  const hidden = new Set<string>();
  for (const arm of displayedBody.matchAll(/ReasonCode::(\w+)/g)) {
    hidden.add(names[arm[1]] ?? snake(arm[1]));
  }
  const displayed = new Map<string, boolean>();
  for (const [code] of variants) displayed.set(code, !hidden.has(code));
  return { variants, displayOrder, displayPriority, displayed };
}

function parseAppendixG(): Map<string, number> {
  const doc = fs.readFileSync(path.join(repoRoot, "docs/prd/PRD-2-protocol.md"), "utf8");
  const section = doc.split("## 부록 G.")[1]?.split("## 부록 I.")[0];
  assert.ok(section, "appendix G not found");
  const table = new Map<string, number>();
  for (const line of section.split("\n")) {
    const cells = line.split("|");
    if (cells.length < 5) continue;
    for (let i = 1; i + 1 < cells.length; i += 2) {
      const value = cells[i].trim();
      const name = cells[i + 1].trim().match(/^`([a-z_]+)`/);
      if (/^\d+$/.test(value) && name) table.set(name[1], Number(value));
    }
  }
  return table;
}

test("all 14 reason codes match the core enum wire values and names", () => {
  const core = parseCoreReason();
  assert.equal(REASON_CODES.length, 14);
  assert.equal(REASON_CODE_NAMES.length, 14);
  assert.equal(core.variants.size, 14);
  assert.deepEqual(new Set(REASON_CODES.map((entry) => entry.code)), new Set(core.variants.keys()));
  for (const entry of REASON_CODES) {
    const variant = core.variants.get(entry.code);
    assert.ok(variant, `core enum missing ${entry.code}`);
    assert.equal(entry.wire, variant.wire, `wire mismatch for ${entry.code}`);
    assert.equal(entry.wire, reasonEntry(entry.code).wire);
    assert.equal(reasonEntryForWire(entry.wire).code, entry.code);
  }
  const appendix = parseAppendixG();
  assert.equal(appendix.size, 14);
  for (const entry of REASON_CODES) assert.equal(entry.wire, appendix.get(entry.code), `appendix G mismatch for ${entry.code}`);
});

test("display priority, visibility and display order match core", () => {
  const core = parseCoreReason();
  for (const entry of REASON_CODES) {
    assert.equal(entry.displayPriority, core.displayPriority.get(entry.code), `display priority ${entry.code}`);
    assert.equal(entry.displayed, core.displayed.get(entry.code), `displayed ${entry.code}`);
  }
  assert.deepEqual([...REASON_DISPLAY_ORDER], core.displayOrder);
  assert.equal(reasonEntry("not_included").displayed, false);
  assert.equal(reasonEntry("quota_exceeded").displayed, false);
  assert.equal(reasonEntry("entitlement_required").displayPriority, reasonEntry("entitlement_expired").displayPriority);
});

test("UI reason selection follows core display priority and unknown fallback", () => {
  assert.equal(selectDisplayReason([]), null);
  assert.equal(selectDisplayReason(["policy_denied", "disabled_local", "entitlement_required"]), "disabled_local");
  assert.equal(selectDisplayReason(["peer_unsupported", "session_mode_forbidden"]), "session_mode_forbidden");
  assert.equal(selectDisplayReason(["entitlement_expired", "entitlement_required"]), "entitlement_required");
  assert.equal(selectDisplayReason(["entitlement_required", "entitlement_expired"]), "entitlement_required");
  assert.equal(selectDisplayReason(["approval_denied", "audit_unavailable"]), "audit_unavailable");
  assert.equal(selectDisplayReason(["policy_denied", "temporarily_unavailable"]), "temporarily_unavailable");
  assert.equal(selectDisplayReason(["not_included", "disabled_local"]), "disabled_local");
  for (const unknown of [0, 15, 254, 255]) {
    assert.equal(reasonEntryForWire(unknown).code, "temporarily_unavailable");
  }
  assert.equal(selectDisplayReason(["disabled_local", "entitlement_required"]), "disabled_local");
});

test("every reason code has en source and ko text with no Han characters", () => {
  assert.deepEqual(new Set(moduleMsgKeys()), new Set(Object.keys(koModuleStrings)));
  for (const entry of REASON_CODES) {
    for (const lang of ["en", "ko"] as const) {
      const label = reasonLabel(entry.code, lang);
      const action = reasonAction(entry.code, lang);
      assert.ok(label.trim().length > 0, `${lang} label ${entry.code}`);
      assert.ok(action.trim().length > 0, `${lang} action ${entry.code}`);
      assert.doesNotMatch(label, HAN, `${lang} label has Han: ${label}`);
      assert.doesNotMatch(action, HAN, `${lang} action has Han: ${action}`);
      assert.deepEqual(reasonText(entry.code, lang), { label, action });
    }
    assert.notEqual(reasonLabel(entry.code, "en"), reasonLabel(entry.code, "ko"));
    assert.ok(moduleStrings[entry.labelKey as keyof typeof moduleStrings]);
    assert.ok(koModuleStrings[entry.labelKey as keyof typeof koModuleStrings]);
  }
});
