"""Exercise the collection outage fixture in the static organization preview."""

import argparse
import re
from pathlib import Path

from check_preview import CLIENTS, Preview, expect, preview_url, redact_queries, sync_playwright


def check_outage(preview):
    page = preview.page
    timeout = preview.wait_ms
    page.goto(preview.url + CLIENTS, wait_until="load")
    preview.rows(50)
    preview.check("outage", True)

    warning = page.get_by_role("status").filter(has_text="보고 수집이 지연")
    site = warning.get_by_role("listitem")
    expect(site).to_contain_text("서울 운영센터 · 마지막 확인", timeout=timeout)
    expect(site.locator("time")).to_be_visible(timeout=timeout)

    rows = preview.by("device-row")
    affected = re.compile("마지막 확인 상태|판정 보류|수집 장애")
    for suffix, labels in (
        ("0001", ("수집 장애", "판정 보류")),
        ("0002", ("보고 지연",)),
        ("0004", ("마지막 확인 상태", "보고 지연")),
    ):
        # Fixture IDs distinguish the two installations sharing a device name.
        device_id = f"primary-installation-{suffix}"
        row = rows.filter(has=page.get_by_text(device_id, exact=True))
        for label in labels:
            expect(row.get_by_text(label, exact=True)).to_be_visible(timeout=timeout)
        if suffix == "0002":
            expect(row).not_to_contain_text(affected, timeout=timeout)
            continue

        preview.layout()
        opener = row.get_by_test_id("open-device")
        opener.focus()
        page.keyboard.press("Enter")
        preview.detail_id(device_id)
        expect(preview.by("detail").get_by_text(labels[-1], exact=True)).to_be_visible(timeout=timeout)
        preview.layout()
        close = preview.by("close-detail")
        close.focus()
        page.keyboard.press("Enter")
        expect(page).to_have_url(re.compile(re.escape(CLIENTS) + "$"), timeout=timeout)
        preview.hidden("detail")
        expect(opener).to_be_focused(timeout=timeout)
        expect(row.get_by_text(labels[-1], exact=True)).to_be_visible(timeout=timeout)
        preview.layout()


def main():
    parser = argparse.ArgumentParser(description="조직 콘솔 수집 장애 브라우저 검증")
    parser.add_argument("url", type=preview_url)
    parser.add_argument("--chrome", action="store_true")
    args = parser.parse_args()

    launch = {"args": [
        "--disable-background-networking", "--disable-component-update", "--no-proxy-server",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost",
    ]}
    if args.chrome:
        launch["channel"] = "chrome"

    failed = False
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(**launch)
        try:
            for profile, width, height in (("desktop", 1440, 900), ("mobile", 390, 844)):
                mobile = profile == "mobile"
                context = browser.new_context(
                    viewport={"width": width, "height": height}, locale="ko-KR",
                    service_workers="block", is_mobile=mobile, has_touch=mobile,
                )
                try:
                    preview = Preview(context, args.url, Path("."), profile, 10, 1500)
                    try:
                        check_outage(preview)
                        if preview.blocked:
                            raise AssertionError("네트워크 차단: " + ", ".join(preview.blocked))
                    except Exception as error:
                        failed = True
                        print(redact_queries(f"{profile} 실패: {error}"))
                    else:
                        print(f"{profile} 통과")
                finally:
                    context.close()
        finally:
            browser.close()
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
