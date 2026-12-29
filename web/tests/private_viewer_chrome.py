"""Chrome driver for the ignored private_viewer_chrome_https_wss Rust test."""

import base64
import json
import os
import sys
import tempfile
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

from private_viewer_denials import check_denials, require

WAIT_MS = 8_000
PROBE = """url => new Promise(resolve => {
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    let opened = false;
    const finish = result => {
        clearTimeout(timer);
        socket.close();
        resolve({opened, result});
    };
    const timer = setTimeout(() => finish("timeout"), 5000);
    socket.onopen = () => { opened = true; };
    socket.onmessage = ({data}) => finish(
        typeof data === "string" ? data : new TextDecoder().decode(data));
    socket.onerror = () => finish("error");
    socket.onclose = () => finish("closed");
})"""


def probe(page, origin):
    return page.evaluate(PROBE, origin.replace("https://", "wss://", 1) + "/ws")


def exercise(browser, origins, credential, locale):
    name, value = credential.split("=", 1)
    context = browser.new_context(locale=locale, service_workers="block")
    context.set_default_timeout(WAIT_MS)
    try:
        context.add_cookies([dict(
            name=name, value=value, url=origins["direct"] + "/",
            secure=True, httpOnly=True, sameSite="Strict",
        )])
        page = context.new_page()
        for mode, frame in (("direct", "direct-sentinel"), ("serve", "serve-socket-sentinel!")):
            origin = origins[mode]
            response = page.goto(origin)
            require(response.status == 200, f"{locale} {mode}: navigation failed")
            require(page.url == origin + "/", f"{locale} {mode}: unexpected navigation URL")
            require(page.title() == "Private viewer fixture", f"{locale} {mode}: missing fixture")
            require(page.evaluate("isSecureContext && navigator.language === " + json.dumps(locale)),
                    f"{locale} {mode}: wrong locale or insecure context")
            require(probe(page, origin) == {"opened": True, "result": frame},
                    f"{locale} {mode}: WSS sentinel missing")
        require(probe(page, origins["direct"]) == {"opened": False, "result": "error"},
                f"{locale}: cross-origin WSS was not rejected")
        context.clear_cookies()
        require(probe(page, origins["serve"]) == {"opened": False, "result": "error"},
                f"{locale}: WSS without credential was not rejected")
    finally:
        context.close()


def main(config):
    origins = config["origins"]
    credential = config["credential"]
    spki = config["spki"]
    require(len(base64.b64decode(spki, validate=True)) == 32, "invalid SPKI pin")
    for origin in origins.values():
        parsed = urlsplit(origin)
        require(parsed.port and origin == f"https://127.0.0.1:{parsed.port}",
                "fixture origins must be HTTPS loopback")
    require(len(set(origins.values())) == len(origins), "fixture origins must be distinct")
    check_denials(origins, config["cert"], credential)
    with tempfile.TemporaryDirectory(prefix="rete-viewer-chrome-") as home, sync_playwright() as pw:
        browser = pw.chromium.launch(
            channel="chrome", headless=True, timeout=WAIT_MS,
            env=dict(PATH=os.environ.get("PATH", os.defpath), HOME=home,
                     USERPROFILE=home, TMPDIR=home),
            args=[
                "--ignore-certificate-errors-spki-list=" + spki,
                "--disable-background-networking", "--disable-component-update",
                "--disable-sync", "--no-proxy-server",
                "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
            ],
        )
        try:
            for locale in ("en-US", "ko-KR"):
                exercise(browser, origins, credential, locale)
        finally:
            browser.close()


if __name__ == "__main__":
    try:
        main(json.load(sys.stdin))
    except AssertionError as error:
        sys.exit(str(error))
    except Exception as error:
        sys.exit(f"Chrome fixture failed ({type(error).__name__})")
    print("PASS: Chrome HTTPS navigation, WSS socket transfer and denial checks")
