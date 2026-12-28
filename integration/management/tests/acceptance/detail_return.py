#!/usr/bin/env python3
"""Check organization device detail return against the local HTTPS/OIDC scale fixture."""

import argparse
import base64
import hashlib
from pathlib import Path
import subprocess
import sys
from traceback import walk_tb


class ArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError(message)


def certificate_pin(cert):
    public_key = subprocess.check_output(
        ["openssl", "x509", "-in", cert, "-pubkey", "-noout"],
        stderr=subprocess.DEVNULL, timeout=10,
    )
    der = subprocess.check_output(
        ["openssl", "pkey", "-pubin", "-outform", "DER"], input=public_key,
        stderr=subprocess.DEVNULL, timeout=10,
    )
    return base64.b64encode(hashlib.sha256(der).digest()).decode("ascii")


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--chrome", action="store_true", help="use installed Chrome")
    args = parser.parse_args()

    from check import api, require, sign_in
    from fleet_scale import ORIGIN, SCALE_SUBJECTS
    from selection import scale_fixture

    config, provider, _ = scale_fixture(args.config.resolve(strict=True))
    subject = SCALE_SUBJECTS[0]
    member = next(member for member in config["members"] if member["subject"] == subject)
    pins = ",".join(certificate_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))

    from detail_guard import observe
    from detail_late import verify_late
    from detail_list import prepare, verify_return
    from playwright.sync_api import expect, sync_playwright

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="chrome" if args.chrome else "chromium",
            args=[f"--ignore-certificate-errors-spki-list={pins}"],
        )
        try:
            for width in (320, 1280):
                with browser.new_context(viewport={"width": width, "height": 900}) as context:
                    page = context.new_page()
                    sign_in(page, ORIGIN, subject)
                    with observe(page):
                        session = api(page, "/me")
                        principal = session["principal"]
                        require(principal["id"] == member["id"] and principal["role"] == "admin",
                                "unexpected scale principal")
                        revision = session["scopeRevision"]
                        require(isinstance(revision, str) and revision, "missing scope revision")
                        first, second = prepare(page, expect, revision)
                        verify_return(page, expect, first, second, revision)
                        verify_late(page, expect, first, second, revision)
        finally:
            browser.close()
    print("PASS PRD-155 detail return and delayed response at 320px and 1280px")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        locations = ", ".join(
            f"{Path(frame.f_code.co_filename).name}:{line}"
            for frame, line in walk_tb(error.__traceback__)
        )
        print(f"FAIL {type(error).__name__} {locations}", file=sys.stderr)
        sys.exit(1)
