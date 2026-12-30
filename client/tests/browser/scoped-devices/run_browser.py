"""Run the device scenarios with intercepted assets and a private Node dialogue."""

import argparse
import json
import os
import select
import subprocess
from contextlib import contextmanager
from pathlib import Path
from time import monotonic

from playwright.sync_api import sync_playwright


@contextmanager
def dialogue(private):
    with subprocess.Popen(
        ["node", str(private / "bridge.mjs")], stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, bufsize=0,
    ) as child:
        def exchange(op, **data):
            payload = json.dumps({"op": op, **data}).encode("ascii") + b"\n"
            assert len(payload) <= 4096 and child.stdin.write(payload) == len(payload)
            deadline = monotonic() + 10
            result = bytearray()
            while not result.endswith(b"\n"):
                wait = max(0, deadline - monotonic())
                assert select.select([child.stdout], [], [], wait)[0], "Device bridge timed out"
                chunk = os.read(child.stdout.fileno(), 65536)
                assert chunk and len(result) + len(chunk) <= 1048576, "Invalid device bridge output"
                result.extend(chunk)
            return json.loads(result)

        try:
            yield exchange
        finally:
            child.stdin.close()
            try:
                status = child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=5)
                raise AssertionError("Device bridge did not stop") from None
            assert status == 0, f"Device bridge exited with {status}"


def screenshot_directory(value, repository):
    path = Path(value)
    if not path.is_absolute() or not path.is_dir() or path.resolve().is_relative_to(repository):
        raise ValueError("--screenshot-dir must be an existing absolute directory outside the repository")
    return path.resolve()


def install_routes(context, assets, origin, html, lang, blocked):
    resources = {
        f"{origin}/?lang={lang}": ("text/html", html),
        f"{origin}/fixture.js": ("text/javascript", assets["fixture.js"]),
        f"{origin}/fixture.css": ("text/css", assets["fixture.css"]),
    }

    def serve(route):
        resource = resources.get(route.request.url)
        if route.request.method == "GET" and resource:
            mime, body = resource
            route.fulfill(content_type=f"{mime}; charset=utf-8", body=body)
        else:
            blocked.append(route.request.resource_type)
            route.abort()

    def reject_socket(socket):
        blocked.append("websocket")
        socket.close()

    context.route("**/*", serve)
    context.route_web_socket("**/*", reject_socket)


def run(browser, assets, origin, html, private, width, lang, scenario):
    context = browser.new_context(
        viewport={"width": width, "height": 900}, locale={"ko": "ko-KR", "en": "en-US"}[lang],
        service_workers="block", accept_downloads=False, is_mobile=width == 320, has_touch=width == 320,
    )
    blocked, errors, downloads = [], [], []
    try:
        install_routes(context, assets, origin, html, lang, blocked)
        page = context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("download", lambda _: downloads.append(True))
        with dialogue(private) as exchange:
            result = scenario(page, exchange, lang)
        assert not errors, f"Page errors ({lang}, {width}px): {errors}"
        assert not blocked, f"Unexpected network requests ({lang}, {width}px): {blocked}"
        assert not downloads, f"Preview triggered a download ({lang}, {width}px)"
        return result
    finally:
        context.close()


def main(client, html, origin, private, check_panel, check_late_denial):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chrome", action="store_true", help="use installed Google Chrome")
    parser.add_argument("--screenshot-dir", help="existing absolute directory outside the repository")
    args = parser.parse_args()
    try:
        directory = screenshot_directory(args.screenshot_dir, client.parent) if args.screenshot_dir else None
    except ValueError as error:
        parser.error(str(error))

    bundle = subprocess.run(
        ["node", str(private / "bundle.mjs")], cwd=client, capture_output=True, text=True, timeout=60,
    )
    assert bundle.returncode == 0, f"Device browser bundle failed:\n{bundle.stderr}"
    assets = json.loads(bundle.stdout)
    assert set(assets) == {"fixture.js", "fixture.css"}, "Unexpected device fixture assets"
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome" if args.chrome else None, args=[
            "--disable-background-networking", "--disable-component-update", "--no-proxy-server",
            "--host-resolver-rules=MAP * ~NOTFOUND",
        ])
        try:
            for width in (320, 1280):
                copies = {}
                for lang in ("ko", "en"):
                    screenshot = directory / f"scoped-devices-{lang}-{width}.png" if directory else None

                    def panel(page, exchange, locale):
                        return check_panel(page, exchange, locale, screenshot)

                    copies[lang] = run(browser, assets, origin, html, private, width, lang, panel)
                    run(browser, assets, origin, html, private, width, lang, check_late_denial)
                assert copies["ko"] != copies["en"], f"Panel did not localize at {width}px"
        finally:
            browser.close()
    print("Scoped organization devices verified in KO and EN at 320px and 1280px")
