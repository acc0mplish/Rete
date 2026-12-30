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
PROBE = """({url, protocols}) => new Promise(resolve => {
    const socket = new WebSocket(url, protocols);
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


def probe(page, origin, protocols=()):
    return page.evaluate(PROBE, dict(
        url=origin.replace("https://", "wss://", 1) + "/ws", protocols=list(protocols),
    ))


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


def fixture_action(page, action, proof):
    return page.evaluate("""async ({action, proof}) => (await fetch("/", {
        method: "POST", headers: {"x-fixture-action": action, "x-fixture-tab": proof},
    })).status""", dict(action=action, proof=proof))


def open_socket(page, proof):
    page.evaluate("""proof => {
        const socket = new WebSocket(location.origin.replace("https:", "wss:") + "/ws",
                                     ["rete-preview", proof]);
        window.fixtureSocket = socket;
        window.fixtureFrames = [];
        socket.onmessage = ({data}) => window.fixtureFrames.push(data);
    }""", proof)
    page.wait_for_function("window.fixtureSocket.readyState === WebSocket.OPEN")


def roundtrip(page, sentinel):
    page.evaluate("value => window.fixtureSocket.send(value)", sentinel)
    page.wait_for_function("value => window.fixtureFrames.includes(value)", arg=sentinel)


def set_fixture_cookie(context, origin, cookie):
    name, value = cookie.split("=", 1)
    context.add_cookies([dict(name=name, value=value, url=origin + "/",
                              secure=True, httpOnly=True, sameSite="Strict")])


def organization_sessions(browser, fixture, credential):
    origin, peers, action = (fixture[key] for key in ("origin", "peers", "action"))
    action = f"{fixture['mode']} {action}"
    rejected = {"opened": False, "result": "error"}
    contexts = []
    try:
        pages = []
        for index, (peer, locale) in enumerate(zip(peers, ("en-US", "ko-KR"), strict=True)):
            context = browser.new_context(locale=locale, service_workers="block")
            contexts.append(context)
            context.set_default_timeout(WAIT_MS)
            page = context.new_page()
            require(page.goto(origin).status == 200, f"{action}: navigation failed")
            require(fixture_action(page, "issue", peer["primary"]) == 403,
                    f"{action}: tab proof alone obtained a grant")
            set_fixture_cookie(context, origin, credential)
            require(fixture_action(page, "issue", peer["primary"]) == 403,
                    f"{action}: private viewer credential acquired an organization role")
            set_fixture_cookie(context, origin, peer["cookie"])
            require(fixture_action(page, "issue", "unverified") == 403,
                    f"{action}: cookie alone obtained a grant")
            require(fixture_action(page, "issue", peer["primary"]) == 204,
                    f"{action}: approved grant issuance failed")
            if index == 0:
                sibling = context.new_page()
                require(sibling.goto(origin).status == 200, f"{action}: sibling navigation failed")
                require(probe(sibling, origin) == rejected,
                        f"{action}: shared cookie admitted a second tab")
                require(probe(sibling, origin, ["rete-preview", peer["sibling"]]) == rejected,
                        f"{action}: sibling proof redeemed the primary grant")

            open_socket(page, peer["primary"])
            roundtrip(page, f"{action}-before-{index}")
            pages.append(page)
        affected, control = pages
        require(probe(affected, origin, ["rete-preview", peers[0]["primary"]]) == rejected,
                f"{action}: grant replay succeeded")
        require(probe(sibling, origin, ["rete-preview", peers[0]["primary"]]) == rejected,
                f"{action}: sibling replay succeeded")
        roundtrip(affected, f"{action}-still-live")
        require(fixture_action(affected, "invalidate", peers[0]["primary"]) == 204,
                f"{action}: invalidation failed")
        affected.wait_for_function("window.fixtureSocket.readyState === WebSocket.CLOSED")
        set_fixture_cookie(contexts[0], origin, peers[0]["cookie"])
        require(fixture_action(affected, "issue", peers[0]["primary"]) == 403,
                f"{action}: invalidated account obtained another grant")
        require(probe(affected, origin, ["rete-preview", peers[0]["primary"]]) == rejected,
                f"{action}: invalidated account opened a socket")
        roundtrip(control, f"{action}-control-after")
    finally:
        for context in contexts:
            context.close()


def main(config):
    origins = config["origins"]
    credential = config["credential"]
    spki = config["spki"]
    require(len(base64.b64decode(spki, validate=True)) == 32, "invalid SPKI pin")
    all_origins = [*origins.values(), *(f["origin"] for f in config.get("organization", []))]
    for origin in all_origins:
        parsed = urlsplit(origin)
        require(parsed.port and origin == f"https://127.0.0.1:{parsed.port}",
                "fixture origins must be HTTPS loopback")
    require(len(set(all_origins)) == len(all_origins), "fixture origins must be distinct")
    sessions = config["organization"]
    if config["require_organization"]:
        expected = {(mode, action) for mode in ("direct", "serve")
                    for action in ("logout", "disabled", "offboarding")}
        require(len(sessions) == len(expected) and
                {(f["mode"], f["action"]) for f in sessions} == expected,
                "incomplete organization route coverage")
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
            for fixture in sessions:
                organization_sessions(browser, fixture, credential)
        finally:
            browser.close()


if __name__ == "__main__":
    try:
        main(json.load(sys.stdin))
    except AssertionError as error:
        sys.exit(str(error))
    except Exception as error:
        sys.exit(f"Chrome fixture failed ({type(error).__name__})")
    print("PASS: Chrome HTTPS/WSS checks for the configured fixtures")
