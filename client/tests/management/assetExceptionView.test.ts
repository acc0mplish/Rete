import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { EnrollmentException, ManagementSession } from "../../src/components/management/contracts.ts";
import { exceptionReasons, exceptionRetries } from "../../src/components/management/exceptionLabels.ts";
import { createTestServer } from "../vite-test-cache.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let view: typeof import("../../src/components/management/AssetException.tsx");

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/AssetException.tsx") as typeof view;
});

after(async () => { await vite?.close(); });

const unset: EnrollmentException = {
  id: "fixture-device",
  siteId: "fixture-site",
  scopeRevision: "fixture-scope",
  revision: "a".repeat(64),
  reason: null,
  retry: null,
  ownerId: null,
  changedAt: null,
};
const changedAt = "2026-12-28T12:34:56.000Z";
const ownerId = "fixture-owner";
const session: ManagementSession = {
  organization: { id: "fixture-org", label: "테스트 조직" },
  principal: { id: "fixture-admin", label: "테스트 관리자", role: "admin" },
  permissions: { organization: true, clients: false },
  scopeRevision: unset.scopeRevision,
  syncedAt: changedAt,
  scope: { sites: [{ id: unset.siteId, label: "사업장" }], groups: [], os: [] },
};

test("unsupported asset exception stays hidden and the supported planned asset starts closed without reading", () => {
  let requests = 0;
  const props: ComponentProps<typeof view.AssetException> = {
    inventory: {
      enrollmentException: async () => {
        requests += 1;
        return { ok: true, data: unset };
      },
    },
    session: { ...session, enrollmentExceptionSupported: true },
    id: unset.id,
    record: { kind: "planned", siteId: unset.siteId, name: "테스트 설치본" },
    onAccessError: () => assert.fail("SSR must not report an access error"),
  };

  for (const unsupported of [{ ...props, session }, { ...props, inventory: {} }]) {
    const html = renderToStaticMarkup(createElement(view.AssetException, unsupported));
    assert.doesNotMatch(html, /asset-exception-(?:toggle|details|refresh)/);
  }

  const html = renderToStaticMarkup(createElement(view.AssetException, props));
  const toggle = html.match(/<button\b[^>]*\bdata-testid="asset-exception-toggle"[^>]*>/)?.[0];
  assert.ok(toggle);
  assert.match(toggle, /\baria-expanded="false"/);
  assert.doesNotMatch(html, /asset-exception-(?:details|refresh)/);
  assert.equal(requests, 0);
});

function renderDetails(data: EnrollmentException): string {
  const html = renderToStaticMarkup(createElement(view.AssetExceptionDetails, { data }));
  assert.match(html, /data-testid="asset-exception-details"/);
  assert.doesNotMatch(html, /<(?:form|button|input|select|textarea|a)\b/i);
  return html;
}

test("unset details show the unset state without a change time", () => {
  const html = renderDetails(unset);
  assert.match(html, /미설정|설정(?:된)?\s*(?:등록 예외가\s*)?없/);
  assert.doesNotMatch(html, /<time\b/);
});

test("configured details show localized labels, owner and UTC change time in a read-only view", () => {
  for (const [reason, reasonLabel] of Object.entries(exceptionReasons)) {
    for (const [retry, retryLabel] of Object.entries(exceptionRetries)) {
      const html = renderDetails({
        ...unset,
        reason: reason as keyof typeof exceptionReasons,
        retry: retry as keyof typeof exceptionRetries,
        ownerId,
        changedAt,
      });
      const copy = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
      assert.ok(html.includes(`<dd>${reasonLabel}</dd>`), reason);
      assert.ok(html.includes(`<dd>${retryLabel}</dd>`), retry);
      assert.ok(html.includes(`<dd>${ownerId}</dd>`));
      assert.match(html, /<time\b[^>]*\bdatetime="2026-12-28T12:34:56\.000Z"[^>]*>[^<]*\bUTC\b/i);
      assert.match(copy, /재시도[^.!?]*(?:실행|수행)[^.!?]*(?:않|없|아니|아닙)/);
      assert.doesNotMatch(copy, /미설정/);
    }
  }
});
