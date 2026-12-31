#!/usr/bin/env python3
"""Smoke-check the REAL published customer portal (no fixtures, no install).

Env: APP_URL (loopback, e.g. http://127.0.0.1:4173/support/), EXPECTED_PACKAGE
(same-origin artifact path, e.g. /downloads/Rete-customer-arm64-beta.dmg), EXPECTED_VERSION.
Selects macOS arm64 beta (ko/en, 320/1280px), asserts published metadata, no Windows/Linux
fallback, x64 disabled, and that one real browser download's SHA-256 matches the metadata.
"""
import base64
import hashlib
import json
import os
import re
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

SCRIPT_ID = "rete-customer-release-metadata"
SCHEMA = "rete.support.customer-releases.v1"
SIGNATURE_ALGORITHMS = {"ed25519", "ecdsa-p256-sha256", "rsa-pss-sha256", "rsa-sha256"}
HASH_RE = re.compile(r"^[0-9a-f]{64}$")
KEY_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
SIG_RE = re.compile(r"^[A-Za-z0-9+/]+={0,2}$")
LOCALES = ["ko-KR", "en-US"]
VIEWPORTS = [{"width": 320, "height": 568}, {"width": 1280, "height": 800}]
ARCH = '[data-testid="download-arch-select"]'
CHANNEL = '[data-testid="download-channel-select"]'
MACOS_BTN = '[data-testid="download-btn-macos"]'
MACOS_RELEASE = '[data-testid="download-release-macos"]'
FRAMES_JS = "() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(null))))"
RELEASE_KEYS = {"role", "platform", "arch", "channel", "version", "url", "sha256", "signature"}

def check(condition, message):
    if not condition:
        raise AssertionError(message)


def require_env(name):
    value = os.environ.get(name, "").strip()
    check(value, f"{name} is required")
    return value


def is_local(url):
    try:
        return urlparse(url).hostname in ("127.0.0.1", "localhost")
    except ValueError:
        return False


APP_URL = require_env("APP_URL")
EXPECTED_PACKAGE = require_env("EXPECTED_PACKAGE")
EXPECTED_VERSION = require_env("EXPECTED_VERSION")
app = urlparse(APP_URL)
check(
    app.scheme == "http" and app.hostname in ("127.0.0.1", "localhost"),
    f"APP_URL must be loopback http://127.0.0.1 or http://localhost, got {APP_URL}",
)
ORIGIN = f"{app.scheme}://{app.netloc}"
base_path = re.sub(r"/+$", "", app.path)
if base_path.endswith("/support"):
    base_path = base_path[: -len("/support")]
SUPPORT_URL = ORIGIN + base_path + "/support/"
check(
    EXPECTED_PACKAGE.startswith("/")
    and not EXPECTED_PACKAGE.startswith("//")
    and not any(ch in EXPECTED_PACKAGE for ch in "?#\\ \t")
    and "/../" not in EXPECTED_PACKAGE
    and "/./" not in EXPECTED_PACKAGE,
    f"EXPECTED_PACKAGE must be a clean same-origin artifact path, got {EXPECTED_PACKAGE!r}",
)
PACKAGE_NAME = EXPECTED_PACKAGE.rsplit("/", 1)[-1]
check(
    PACKAGE_NAME and EXPECTED_PACKAGE.lower().endswith((".dmg", ".pkg")),
    f"EXPECTED_PACKAGE must be a macOS .dmg or .pkg path, got {EXPECTED_PACKAGE!r}",
)
PACKAGE_URL = ORIGIN + EXPECTED_PACKAGE


def frames(page):
    page.evaluate(FRAMES_JS)


def pick(page, arch, channel):
    page.select_option(ARCH, arch)
    page.select_option(CHANNEL, channel)
    frames(page)


def read_metadata(page):
    raw = page.evaluate(
        """(id) => {
            const node = document.getElementById(id);
            if (!node) return null;
            return { tag: node.tagName, type: node.getAttribute('type'),
                     hasSrc: node.hasAttribute('src'), text: node.textContent };
        }""",
        SCRIPT_ID,
    )
    check(raw is not None, f"published portal has no #{SCRIPT_ID} metadata document")
    check(raw["tag"] == "SCRIPT", f"#{SCRIPT_ID} is not a SCRIPT element: {raw['tag']}")
    check(raw["type"] == "application/json", f"#{SCRIPT_ID} type is {raw['type']!r}, not application/json")
    check(not raw["hasSrc"], f"#{SCRIPT_ID} must be inline, not external")
    text = raw["text"]
    check(isinstance(text, str) and text.strip() != "", f"#{SCRIPT_ID} metadata is empty")
    try:
        return json.loads(text)
    except ValueError as error:
        raise AssertionError(f"#{SCRIPT_ID} metadata is not valid JSON: {error}") from error


def assert_metadata(doc):
    check(
        isinstance(doc, dict) and set(doc.keys()) == {"schema", "releases"} and doc["schema"] == SCHEMA,
        f"unexpected metadata document shape/schema: {doc if not isinstance(doc, dict) else doc.get('schema')!r}",
    )
    releases = doc["releases"]
    check(isinstance(releases, list) and releases, "metadata releases must be a non-empty list")
    matches = [
        e for e in releases
        if isinstance(e, dict)
        and (e.get("role"), e.get("platform"), e.get("arch"), e.get("channel")) == ("customer", "macos", "arm64", "beta")
    ]
    check(matches, "published metadata has no customer/macos/arm64/beta release")
    exact = [e for e in matches if e.get("version") == EXPECTED_VERSION]
    check(
        len(exact) == 1,
        f"expected exactly one customer/macos/arm64/beta release at version {EXPECTED_VERSION}, found {len(exact)}: "
        f"{[e.get('version') for e in matches]}",
    )
    release = exact[0]
    check(set(release.keys()) == RELEASE_KEYS, f"release entry has unexpected keys: {sorted(release.keys())}")
    check(release["url"] == EXPECTED_PACKAGE, f"metadata url {release['url']!r} != EXPECTED_PACKAGE {EXPECTED_PACKAGE!r}")
    sha = release["sha256"]
    check(isinstance(sha, str) and HASH_RE.match(sha), f"metadata sha256 is not 64 lowercase hex chars: {sha!r}")
    sig = release["signature"]
    check(
        isinstance(sig, dict) and set(sig.keys()) == {"algorithm", "keyId", "value"},
        f"metadata signature has unexpected shape: {sig!r}",
    )
    check(sig["algorithm"] in SIGNATURE_ALGORITHMS, f"unsupported signature algorithm: {sig['algorithm']!r}")
    key_id, value = sig["keyId"], sig["value"]
    check(isinstance(key_id, str) and KEY_ID_RE.match(key_id), f"invalid signature keyId: {key_id!r}")
    check(
        isinstance(value, str) and 40 <= len(value) <= 2048 and len(value) % 4 == 0 and SIG_RE.match(value),
        f"invalid signature value (expected base64, 40..2048 chars): {value!r}",
    )
    try:
        raw_sig = base64.b64decode(value, validate=True)
    except Exception as error:  # surfaced as an assertion detail
        raise AssertionError(f"signature value is not decodable base64: {error}") from error
    check(len(raw_sig) >= 32, f"decoded signature is too short ({len(raw_sig)} bytes)")
    return release


def button_state(page, platform):
    return page.locator(f'[data-testid="download-btn-{platform}"]').evaluate(
        """el => ({ tag: el.tagName, href: el.getAttribute('href'), resolved: el.href,
                    download: el.getAttribute('download'),
                    disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true' })"""
    )


def assert_macos_enabled(page, ctx):
    b = button_state(page, "macos")
    check(
        b["tag"] == "A" and not b["disabled"] and b["href"] == EXPECTED_PACKAGE
        and b["resolved"] == PACKAGE_URL and b["download"] == PACKAGE_NAME,
        f"{ctx} download-btn-macos is not a correct anchor for {EXPECTED_PACKAGE}: {json.dumps(b)}",
    )


def assert_disabled(page, platform, ctx):
    b = button_state(page, platform)
    check(
        b["tag"] == "BUTTON" and b["disabled"] and b["href"] is None,
        f"{ctx} download-btn-{platform} is not a disabled button: {json.dumps(b)}",
    )
    check(page.locator(f'[data-testid="download-release-{platform}"]').count() == 0,
          f"{ctx} download-release-{platform} details shown while disabled")
    page.locator(f'[data-testid="download-reason-{platform}"]').wait_for(state="visible", timeout=5000)


def disclose_and_check(page, ctx, release):
    sig = release["signature"]
    page.locator(f"{MACOS_RELEASE} details").evaluate("d => { d.open = false; }")
    page.locator(f"{MACOS_RELEASE} summary").click()
    frames(page)
    state = page.evaluate(
        """(sel) => {
            const details = document.querySelector(sel).querySelector('details');
            return { open: details.open, text: details.textContent,
                     codes: [...details.querySelectorAll('code')].map(c => c.textContent),
                     vw: innerWidth, sw: document.scrollingElement.scrollWidth,
                     bw: document.body.scrollWidth };
        }""",
        MACOS_RELEASE,
    )
    expected_codes = [release["sha256"], sig["value"], sig["keyId"], PACKAGE_NAME, sig["algorithm"]]
    missing = [value for value in expected_codes if value not in state["codes"]]
    check(state["open"] and not missing, f"{ctx} disclosure open={state['open']}, missing full values {json.dumps(missing)}")
    check(EXPECTED_VERSION in state["text"], f"{ctx} release disclosure does not show version {EXPECTED_VERSION!r}")
    check(
        state["sw"] <= state["vw"] + 1 and state["bw"] <= state["vw"] + 1,
        f"{ctx} horizontal overflow with disclosure open: {json.dumps({k: state[k] for k in ('vw', 'sw', 'bw')})}",
    )


def verify_download(page, release):
    with page.expect_download(timeout=60000) as info:
        page.locator(MACOS_BTN).click()
    download = info.value
    failure = download.failure()
    check(failure is None, f"browser download failed: {failure}")
    check(download.url == PACKAGE_URL, f"download URL {download.url!r} != {PACKAGE_URL!r}")
    check(download.suggested_filename == PACKAGE_NAME,
          f"download filename {download.suggested_filename!r} != {PACKAGE_NAME!r}")
    path = download.path()
    check(path is not None, "browser download produced no local file")
    digest = hashlib.sha256()
    size = 0
    with open(path, "rb") as handle:
        while True:
            chunk = handle.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
            size += len(chunk)
    actual = digest.hexdigest()
    check(size > 0, "downloaded package is empty")
    check(actual == release["sha256"], f"downloaded package SHA-256 {actual} != metadata sha256 {release['sha256']}")
    return size


def run_locale(browser, lang, do_download):
    context = browser.new_context(
        locale=lang, viewport={"width": 1280, "height": 800}, service_workers="block", accept_downloads=True
    )
    external = []

    def route_handler(route, request):
        url = request.url
        if re.match(r"^https?:", url, re.IGNORECASE) and not is_local(url):
            external.append(url)
            route.abort()
        else:
            route.continue_()

    context.route("**/*", route_handler)
    page = context.new_page()
    try:
        page.goto(SUPPORT_URL, wait_until="domcontentloaded")
        page.locator(ARCH).wait_for(state="visible", timeout=30000)
        page.locator(CHANNEL).wait_for(state="visible", timeout=30000)
        want_lang = "ko" if lang.startswith("ko") else "en"
        check(page.evaluate("() => document.documentElement.lang") == want_lang,
              f"[lang={lang}] html lang mismatch, expected {want_lang!r}")
        pick(page, "arm64", "beta")
        release = assert_metadata(read_metadata(page))
        page.locator(MACOS_RELEASE).wait_for(state="visible", timeout=10000)
        assert_macos_enabled(page, f"[lang={lang}] macos arm64 beta")
        for viewport in VIEWPORTS:
            page.set_viewport_size(viewport)
            frames(page)
            ctx = f"[lang={lang} width={viewport['width']}]"
            disclose_and_check(page, ctx, release)
            assert_macos_enabled(page, ctx)
        for platform in ("windows", "linux"):
            assert_disabled(page, platform, f"[lang={lang}] {platform} must not fall back at arm64/beta")
        pick(page, "x64", "beta")
        assert_disabled(page, "macos", f"[lang={lang}] arch=x64 beta is unsupported")
        pick(page, "arm64", "beta")
        assert_macos_enabled(page, f"[lang={lang}] restored arm64/beta")
        page.set_viewport_size({"width": 1280, "height": 800})
        frames(page)
        if do_download:
            size = verify_download(page, release)
            print(f"[lang={lang}] downloaded {PACKAGE_NAME} ({size} bytes), sha256 matches published metadata")
        check(not external, f"[lang={lang}] external requests attempted: {', '.join(external)}")
    finally:
        context.close()


def main():
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome", headless=True)
        try:
            for index, lang in enumerate(LOCALES):
                run_locale(browser, lang, do_download=(index == 0))
        finally:
            browser.close()
    print(
        f"OK: {EXPECTED_PACKAGE} version {EXPECTED_VERSION} verified as customer macos arm64 beta "
        f"for {', '.join(LOCALES)} at 320/1280 widths; real download hash, signature and no-fallback checks passed"
    )


if __name__ == "__main__":
    main()
