import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import type { EnrollmentEvent } from "../../src/components/management/contracts.ts";
import type { GenerationComparison as ComparisonComponent } from "../../src/components/management/GenerationComparison.tsx";
import type { InstallationEvidence as EvidenceComponent } from "../../src/components/management/InstallationEvidence.tsx";

let vite: ViteDevServer | undefined;
let GenerationComparison: typeof ComparisonComponent;
let InstallationEvidence: typeof EvidenceComponent;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ GenerationComparison } = await vite.ssrLoadModule("/src/components/management/GenerationComparison.tsx"));
  ({ InstallationEvidence } = await vite.ssrLoadModule("/src/components/management/InstallationEvidence.tsx"));
});

after(async () => {
  await vite?.close();
});

const recordedAt = "2026-12-27T18:12:13Z";

function event(generation: number, siteId: string, kind: EnrollmentEvent["kind"]): EnrollmentEvent {
  return { kind, generation, siteId, recordedAt };
}

test("compares the first server record for the reference and greatest visible lower generation", () => {
  const events = Object.freeze([
    event(1, "too-old", "registered"),
    event(7, "too-new", "replaced"),
    event(6, "reference-first", "moved"),
    event(3, "previous-first", "retired"),
    { ...event(6, "reference-later", "replaced"), recordedAt: "2026-12-30T00:00:00Z" },
    { ...event(3, "previous-later", "reactivated"), recordedAt: "2026-12-29T00:00:00Z" },
  ]);
  const html = renderToStaticMarkup(createElement(GenerationComparison, { generation: 6, events }));

  assert.match(html, /현재 세대 \(6\).*사업장 이동.*<dd>6<\/dd>.*reference-first/);
  assert.match(html, /조회 가능한 이전 세대.*퇴역.*<dd>3<\/dd>.*previous-first/);
  assert.match(html, /기록 시각 \(KST\).*datetime="2026-12-27T18:12:13Z">26\. 12\. 28\. 오전 3:12:13/i);
  assert.doesNotMatch(html, /too-new|too-old|reference-later|previous-later|<li\b/);
});

test("reports missing reference and previous records independently", () => {
  const missingReference = renderToStaticMarkup(createElement(GenerationComparison, {
    generation: 4, retired: true, events: [event(2, "visible-previous", "retired")],
  }));
  assert.match(missingReference, /퇴역 당시 세대 \(4\).*표시된 기록에서 미확인.*조회 가능한 이전 세대.*visible-previous/);
  assert.equal(missingReference.match(/미확인/g)?.length, 1);

  const missingPrevious = renderToStaticMarkup(createElement(GenerationComparison, {
    generation: 4, events: [event(4, "visible-reference", "baseline")],
  }));
  assert.match(missingPrevious, /현재 세대 \(4\).*visible-reference.*조회 가능한 이전 세대.*표시된 기록에서 미확인/);
  assert.match(missingPrevious, /조회 권한이 있는 사업장.*최대 20건.*이전 세대가 있을 수 있습니다/);
  assert.equal(missingPrevious.match(/미확인/g)?.length, 1);

  const empty = renderToStaticMarkup(createElement(GenerationComparison, { generation: 4, events: [] }));
  assert.equal(empty.match(/미확인/g)?.length, 2);
});

test("detail renders comparison outside the existing timeline and only with enrollment", () => {
  const Timestamp = ({ value }: { value: string }) => createElement("time", { dateTime: value }, value);
  const events = [event(2, "current-site", "moved"), event(1, "older-site", "registered")];
  const html = renderToStaticMarkup(createElement(InstallationEvidence, {
    enrollment: { generation: 2, events }, Timestamp,
  }));
  assert.match(html, /data-testid="enrollment-history".*<ol[^>]*>.*<li>.*current-site.*<li>.*older-site.*<\/ol><\/section><section[^>]*data-testid="generation-comparison"/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(InstallationEvidence, { Timestamp })), /generation-comparison/);
});
