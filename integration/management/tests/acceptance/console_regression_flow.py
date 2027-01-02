#!/usr/bin/env python3
"""Disposable local Chrome console regression runner (#193 #194 #198 #200 #206)."""
import argparse, json, os, traceback
from pathlib import Path
from check import require, sign_in, spki_pin
from console_device import bootstrap
from console_approval_pages import check_approval_pages
from console_bulk_race import check_bulk_identity
from console_contract_checks import check_locked_module, check_device_history
from console_expiry_check import check_member_expiry
from console_fleet_checks import check_approval_unknown, check_reselection
from console_return_checks import check_history, check_quick_search

ORIGIN = "https://console.localhost:30443"
ISSUER = "https://localhost:30449"
CALLBACK = ORIGIN + "/auth/callback"
ADMIN = "m1"
FLEET = "/#/console/devices"
LOCAL = (ORIGIN, ISSUER)
ROWS = ".rc-fleet tbody .rc-dev"
EXPECTED_DEVICES = 2
TIMEOUT_MS = 12000
CASES = (
    ("check_history", check_history),
    ("check_quick_search", check_quick_search),
    ("check_reselection", check_reselection),
    ("check_approval_unknown", check_approval_unknown),
    ("check_bulk_identity", check_bulk_identity),
    ("check_member_expiry", check_member_expiry),
    ("check_locked_module", check_locked_module),
    ("check_device_history", check_device_history),
    ("check_approval_pages", check_approval_pages),
)


def run_case(browser, origin, check, expect):
    context = browser.new_context(viewport={"width": 1280, "height": 720})
    external = []

    def on_route(route):
        url = route.request.url
        if url in LOCAL or url.startswith((ORIGIN + "/", ISSUER + "/", "data:", "blob:")):
            route.continue_()
        else:
            external.append(url)
            route.abort()

    try:
        context.route("**/*", on_route)
        page = context.new_page()
        page.set_default_timeout(TIMEOUT_MS)
        sign_in(page, origin, "u1")
        session, _ = bootstrap(page)
        require(isinstance(session, dict) and isinstance(session.get("principal"), dict)
                and session["principal"].get("id") == ADMIN
                and session["principal"].get("role") == "admin",
                "u1 must be the disposable admin m1")
        page.goto(origin + FLEET)
        page.get_by_test_id("fleet-tab-all").click()
        expect(page.locator(ROWS)).to_have_count(EXPECTED_DEVICES)
        expect(page.locator(ROWS).first).to_be_visible()
        check(page, origin, expect)
        require(not external, "console attempted a request outside the local origins")
    finally:
        context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    for flag in ("--chrome", "--disposable-fixture"):
        parser.add_argument(flag, action="store_true")
    args = parser.parse_args()
    case_name = "setup"
    saved_ca = os.environ.get("NODE_EXTRA_CA_CERTS")
    try:
        require(args.disposable_fixture, "--disposable-fixture is required")
        config_path = args.config.resolve(strict=True)
        config = json.loads(config_path.read_text(encoding="utf-8"))
        provider = json.loads(config_path.with_name("provider.json").read_text(encoding="utf-8"))
        require(isinstance(config, dict) and isinstance(provider, dict), "fixture config shape mismatch")
        origin = config.get("origin")
        require(origin == ORIGIN, "config origin is not the disposable console origin")
        oidc = config.get("oidc")
        require(isinstance(oidc, dict) and oidc.get("issuer") == ISSUER, "config OIDC issuer mismatch")
        require(provider.get("issuer") == ISSUER, "provider OIDC issuer mismatch")
        require(provider.get("redirectUri") == CALLBACK, "provider callback mismatch")
        require(provider.get("testConsoleFixture") is True, "provider is not the disposable console fixture")
        ca = config_path.with_name("ca.pem")
        require(ca.is_file(), "fixture private CA is missing")
        pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
        from playwright.sync_api import expect, sync_playwright
        os.environ["NODE_EXTRA_CA_CERTS"] = str(ca)
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(channel="chrome" if args.chrome else "chromium",
                headless=True, args=[f"--ignore-certificate-errors-spki-list={pins}"])
            try:
                for case_name, check in CASES:
                    run_case(browser, origin, check, expect)
            finally:
                browser.close()
    except Exception as exc:
        frames = [f for f in traceback.extract_tb(exc.__traceback__) if f.filename == __file__]
        where = f"{frames[-1].name}:{frames[-1].lineno}" if frames else "setup"
        print(f"FAIL console regression {case_name} at {where}")
        return 1
    finally:
        if saved_ca is None:
            os.environ.pop("NODE_EXTRA_CA_CERTS", None)
        else:
            os.environ["NODE_EXTRA_CA_CERTS"] = saved_ca
    print(f"PASS console regression flow {len(CASES)}/{len(CASES)} checks on disposable local fixture")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
