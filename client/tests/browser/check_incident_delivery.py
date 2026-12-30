"""Check the isolated incident delivery panel in Chrome with in-memory assets."""

import json
import subprocess
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://127.0.0.1"
HTML = """<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">
<div id="root" class="rete-ms"></div><script type="module" src="/fixture.js"></script></html>"""
BUNDLE = """
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const { output } = await build({
  configFile: false, envFile: false, publicDir: false,
  logLevel: 'silent', plugins: [react()],
  build: {
    write: false, cssCodeSplit: false, modulePreload: false,
    rolldownOptions: {
      input: 'tests/browser/incident-delivery.js',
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
SOURCES = ("api", "database", "worker", "collector", "relay", "device")
COPY = {
    "ko": {
        "title": "장애 통지", "open": "처리 대기", "ack": "확인됨", "assigned": "배정됨",
        "unassigned": "미배정", "current": "예비 경로 · 전달 대기", "empty": "시도 기록 없음",
        "primary": ("1회차 · 전달 실패", "2회차 · 전달됨"),
        "fallback": ("1회차 · 결과 불명", "2회차 · 전달 대기"),
        "sources": ("관리 API 장애", "데이터베이스 장애", "작업 처리기 장애", "수집기 장애",
                    "중계 장애", "기기 보고 장애"),
        "zone": "(KST)",
    },
    "en": {
        "title": "Incident delivery", "open": "Open", "ack": "Acknowledged", "assigned": "Assigned",
        "unassigned": "Unassigned", "current": "Backup route · Pending", "empty": "No attempts recorded",
        "primary": ("Attempt 1 · Failed", "Attempt 2 · Delivered"),
        "fallback": ("Attempt 1 · Unknown", "Attempt 2 · Pending"),
        "sources": ("Management API outage", "Database outage", "Worker outage", "Collector outage",
                    "Relay outage", "Device reporting incident"),
        "zone": "(UTC)",
    },
}


def check_panel(page, lang):
    copy = COPY[lang]
    page.goto(f"{ORIGIN}/?lang={lang}")
    panel = page.get_by_role("region", name=copy["title"], exact=True)
    expect(panel).to_be_visible()
    expect(panel).to_have_attribute("lang", lang)

    def field(name):
        return panel.get_by_test_id(f"incident-delivery-{name}")

    expect(field("state")).to_have_text(copy["open"])
    expect(field("owner")).to_have_text(copy["assigned"])
    expect(field("current")).to_have_text(copy["current"])
    for route in ("primary", "fallback"):
        attempts = field(route).get_by_role("listitem")
        expect(attempts).to_have_count(2)
        for index, label in enumerate(copy[route]):
            expect(attempts.nth(index)).to_contain_text(label)
            expect(attempts.nth(index).locator("time")).to_contain_text(copy["zone"])
    expect(field("fallback").locator("time").first).to_have_attribute(
        "datetime", "2026-12-30T00:01:00.000Z",
    )

    for source, label in zip(SOURCES, copy["sources"], strict=True):
        page.evaluate("(source) => window.incidentDeliveryFixture.source(source)", source)
        expect(field("cause")).to_have_text(label)
    expect(panel.locator(
        "button, a, input, select, textarea, form, [role=button], [contenteditable], [tabindex]"
    )).to_have_count(0)
    if "private-" in panel.evaluate("(element) => element.outerHTML"):
        raise AssertionError("Private identifiers appeared in the incident panel")
    if not panel.evaluate("""(element) => {
        const cards = [...element.querySelector('.rm-incident-delivery-routes').children];
        return innerWidth === 320 &&
          [document.documentElement, element, ...cards].every(node => node.scrollWidth <= node.clientWidth) &&
          cards.every(card => getComputedStyle(card).borderTopWidth === '1px') &&
          cards[1].getBoundingClientRect().top >= cards[0].getBoundingClientRect().bottom;
    }"""):
        raise AssertionError(f"Invalid {lang} panel layout at 320px")

    for transition in ("deny", "switchIdentity"):
        page.evaluate("() => window.incidentDeliveryFixture.source('collector')")
        expect(panel).to_be_visible()
        page.evaluate("(action) => window.incidentDeliveryFixture[action]()", transition)
        expect(panel).to_have_count(0)
        if "private-" in page.locator("#root").inner_html():
            raise AssertionError(f"Stale private identifiers survived {transition}")
    page.evaluate("() => window.incidentDeliveryFixture.freshRead()")
    expect(field("cause")).to_have_text(copy["sources"][4])
    expect(field("state")).to_have_text(copy["ack"])
    expect(field("owner")).to_have_text(copy["unassigned"])
    expect(field("current")).to_have_text(copy["empty"])
    for route in ("primary", "fallback"):
        expect(field(route)).to_contain_text(copy["empty"])
        expect(field(route).locator("li")).to_have_count(0)


def main():
    bundle = subprocess.run(
        ["node", "--input-type=module", "-e", BUNDLE], cwd=CLIENT,
        capture_output=True, text=True, check=True, timeout=60,
    )
    files = json.loads(bundle.stdout)
    if set(files) != {"fixture.js", "fixture.css"}:
        raise AssertionError("Unexpected fixture assets")
    assets = {
        f"{ORIGIN}/?lang=ko": ("text/html", HTML),
        f"{ORIGIN}/?lang=en": ("text/html", HTML),
        f"{ORIGIN}/fixture.js": ("text/javascript", files["fixture.js"]),
        f"{ORIGIN}/fixture.css": ("text/css", files["fixture.css"]),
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
            for lang, locale in (("ko", "ko-KR"), ("en", "en-US")):
                context = browser.new_context(
                    viewport={"width": 320, "height": 844}, locale=locale, service_workers="block",
                    is_mobile=True, has_touch=True,
                )
                try:
                    context.route("**/*", serve)
                    context.route_web_socket("**/*", reject_socket)
                    check_panel(context.new_page(), lang)
                finally:
                    context.close()
        finally:
            browser.close()
    if blocked:
        raise AssertionError(f"Unexpected network request types: {blocked}")
    print("Incident delivery verified at 320px in ko and en")


if __name__ == "__main__":
    main()
