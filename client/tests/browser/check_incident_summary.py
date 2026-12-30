"""Check incident summaries on the management clients page in isolated Chrome."""

import json
import re
import subprocess
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://127.0.0.1"
CSS = CLIENT / "src/components/management/incidentSummary.css"
HTML = """<!doctype html><html lang="ko"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">
<div id="root"></div><script type="module" src="/fixture.js"></script></html>"""
BUNDLE = """
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const { output } = await build({
  configFile: false, envFile: false, publicDir: false,
  logLevel: 'silent', plugins: [react()],
  build: {
    write: false, cssCodeSplit: false, modulePreload: false,
    rolldownOptions: {
      input: 'tests/browser/incident-summary.js',
      output: {
        inlineDynamicImports: true,
        entryFileNames: 'fixture.js',
        assetFileNames: 'fixture[extname]',
      },
    },
  },
});
process.stdout.write(JSON.stringify(Object.fromEntries(
  output.map(entry => [entry.fileName, entry.type === 'chunk' ? entry.code : entry.source]),
)));
"""
INSPECT_STYLES = """(summary, tokens) => {
  const groups = summary.querySelector('.rm-incident-summary-groups');
  const cards = [...groups.children];
  const shell = summary.closest('.rete-ms');
  const shellStyle = getComputedStyle(shell);
  return {
    unresolved: tokens.filter(token => !shellStyle.getPropertyValue(token).trim()
      || [summary, ...cards].some(element => !getComputedStyle(element).getPropertyValue(token).trim())),
    borders: cards.map(card => {
      const style = getComputedStyle(card);
      return [style.borderTopStyle, style.borderTopWidth];
    }),
    width: innerWidth,
    overflow: [document.documentElement, shell, summary, groups, ...cards]
      .some(element => element.scrollWidth > element.clientWidth),
    stacked: cards[1].getBoundingClientRect().top >= cards[0].getBoundingClientRect().bottom,
  };
}"""
OUTAGE = "수집 장애 · 영향 사업장 2곳 · 영향 기기 25대"
DELAY = "보고 지연 · 영향 사업장 1곳 · 영향 기기 6대"


def check_summary(page):
    page.goto(ORIGIN + "/#/manage/clients")
    diagnostics = page.get_by_test_id("site-diagnostics")
    toggle = diagnostics.get_by_test_id("toggle-diagnostics")
    expect(toggle).to_contain_text("사업장 진단")
    expect(toggle).to_contain_text("영향 사업장 3곳 · 영향 기기 31대")
    toggle.click()
    summary = diagnostics.get_by_role("region", name="장애 집계 요약", exact=True)
    expect(summary).to_be_visible()
    source = summary.get_by_test_id("incident-summary-source")
    expect(source).to_have_text(
        "자료 출처: 현재 조회 결과의 사업장 진단(siteDiagnostics) · 보고 상태 필터 제외"
    )
    outage = summary.get_by_test_id("incident-summary-collection-outage")
    delay = summary.get_by_test_id("incident-summary-report-delay")
    expect(outage.locator("dt")).to_have_text("수집 장애")
    expect(delay.locator("dt")).to_have_text("보고 지연")
    expect(delay).to_contain_text("보고 지연 3대 · 장기 미보고 2대 · 최초 미보고 1대")
    expect(delay.locator("time")).to_have_count(0)
    expect(outage.locator("time")).to_have_count(1)
    expect(outage.locator("time")).to_have_attribute("datetime", "2026-12-25T00:26:00.000Z")
    expect(outage.locator("time")).to_contain_text("(KST)")
    expect(outage).to_contain_text("기록 사업장 1곳")
    expect(outage).to_contain_text("마지막 확인 시각 기록 없음 1곳 · 정상 여부는 판단하지 않습니다.")
    expect(summary.locator("button, a, input, select, textarea, form, [role=button], [contenteditable]")).to_have_count(0)

    tokens = sorted(set(re.findall(r"var\((--klic-[\w-]+)", CSS.read_text(encoding="utf-8"))))
    assert tokens, "No incident summary tokens found"
    styles = summary.evaluate(INSPECT_STYLES, tokens)
    assert not styles["unresolved"], styles["unresolved"]
    assert styles["borders"] == [["solid", "1px"], ["solid", "1px"]], styles
    assert styles["width"] == 320 and not styles["overflow"] and styles["stacked"], styles

    control = diagnostics.get_by_role("combobox", name="진단 원인", exact=True)
    expect(control.locator("option")).to_have_text(["전체", "수집 장애", "보고 지연"])
    rows = diagnostics.get_by_test_id("diagnostic-site")
    filtered = summary.get_by_test_id("incident-summary-filtered")
    for value, label, sites, devices in (
        ("all", "전체", 3, 31),
        ("report-delay", "보고 지연", 1, 6),
        ("collection-outage", "수집 장애", 2, 25),
        ("all", "전체", 3, 31),
    ):
        control.select_option(value)
        expect(rows).to_have_count(sites)
        expect(outage).to_contain_text(OUTAGE)
        expect(delay).to_contain_text(DELAY)
        expect(summary.get_by_test_id("incident-summary-filter")).to_contain_text(f"현재 원인 필터: {label} ·")
        if value == "all":
            expect(filtered).to_have_count(0)
        else:
            expect(filtered).to_have_text(f"현재 필터 표시 대상: {label} {sites}곳 · {devices}대")
            for row in rows.all():
                expect(row).to_contain_text(label)
        markup = summary.evaluate("(element) => element.outerHTML")
        assert all(value not in markup for value in ("primary-site-", "합성 원본", "data-site-id")), (
            "Source site identifiers or labels leaked into the summary"
        )


def main():
    bundle = subprocess.run(
        ["node", "--input-type=module", "-e", BUNDLE], cwd=CLIENT,
        capture_output=True, text=True, check=True, timeout=60,
    )
    files = json.loads(bundle.stdout)
    assert set(files) == {"fixture.js", "fixture.css"}, "Unexpected fixture assets"
    assets = {
        ORIGIN + "/": ("text/html", HTML),
        ORIGIN + "/fixture.js": ("text/javascript", files["fixture.js"]),
        ORIGIN + "/fixture.css": ("text/css", files["fixture.css"]),
    }
    blocked = []

    def serve(route):
        resource = assets.get(route.request.url)
        if route.request.method == "GET" and resource:
            mime, body = resource
            route.fulfill(content_type=mime + "; charset=utf-8", body=body)
        else:
            blocked.append(route.request.resource_type)
            route.abort()

    def reject_socket(socket):
        blocked.append("websocket")
        socket.close()

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome", args=[
            "--disable-background-networking", "--disable-component-update", "--no-proxy-server",
            "--host-resolver-rules=MAP * ~NOTFOUND",
        ])
        try:
            context = browser.new_context(
                viewport={"width": 320, "height": 844}, locale="ko-KR", service_workers="block",
                is_mobile=True, has_touch=True,
            )
            context.route("**/*", serve)
            context.route_web_socket("**/*", reject_socket)
            check_summary(context.new_page())
            assert not blocked, f"Unexpected network request types: {blocked}"
        finally:
            browser.close()
    print("320px Chrome 장애 집계 요약 통과")


if __name__ == "__main__":
    main()
