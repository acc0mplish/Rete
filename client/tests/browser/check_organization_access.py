"""Check the organization access review in Chrome with in-memory assets."""

import json
import subprocess
from datetime import datetime, timezone
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from organization_access_cases import check_panel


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
      input: 'tests/browser/organization-access.js',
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


def check_layout(root, lang):
    if not root.evaluate("""(element) => {
        const nodes = [document.documentElement, element, ...element.querySelectorAll('*')];
        return document.documentElement.scrollWidth <= document.documentElement.clientWidth &&
          nodes.every(node => {
            if (node.clientWidth === 0) return true;
            if (node.scrollWidth > node.clientWidth + 1) return false;
            const rect = node.getBoundingClientRect();
            return rect.left >= -0.5 && rect.right <= innerWidth + 0.5;
          });
    }"""):
        raise AssertionError(f"Organization access clipped in {lang}")


def open_panel(page, lang, width):
    page.clock.install(time=datetime(2026, 1, 1, tzinfo=timezone.utc))
    page.clock.pause_at(datetime(2026, 1, 2, tzinfo=timezone.utc))
    page.goto(f"{ORIGIN}/?lang={lang}")
    root = page.get_by_test_id("organization-access")
    expect(root).to_have_attribute("lang", lang)
    if lang == "ko":
        organization = page.get_by_test_id("organization")
        expect(organization.get_by_test_id("org-target-members").get_by_test_id("organization-access")).to_be_visible()
        jump = organization.get_by_test_id("org-jump-members")
        jump.focus()
        page.keyboard.press("Enter")
        expect(organization.get_by_test_id("org-target-members")).to_be_focused()
    else:
        expect(page.locator("#root > *")).to_have_count(1)
        expect(page.locator("#root > [data-testid=organization-access]")).to_be_visible()
    check_layout(root, f"{lang} {width}px")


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
            for width in (320, 1280):
                for lang, locale in (("ko", "ko-KR"), ("en", "en-US")):
                    context = browser.new_context(
                        viewport={"width": width, "height": 900}, locale=locale, service_workers="block",
                        is_mobile=width == 320, has_touch=width == 320,
                    )
                    errors = []
                    try:
                        context.route("**/*", serve)
                        context.route_web_socket("**/*", reject_socket)
                        page = context.new_page()
                        page.on("pageerror", lambda error: errors.append(str(error).partition("\n")[0][:240]))
                        open_panel(page, lang, width)
                        check_panel(page, lang)
                    finally:
                        context.close()
                        if errors:
                            raise AssertionError(f"Synthetic review pageerror ({lang}, {width}px): {errors!r}")
        finally:
            browser.close()
    if blocked:
        raise AssertionError(f"Unexpected network request types: {blocked}")
    print("Organization access verified at 320px and desktop in ko and en")


if __name__ == "__main__":
    main()
