"""Exercise site and group navigation in the static organization preview."""

import argparse
import re
from pathlib import Path

from check_preview import (
    CLIENTS, ORGANIZATION, Preview, expect, number, preview_url, redact_queries, sync_playwright,
)


SITE = "primary-site-1"
GROUP = "primary-site-1-group-1"


def check_list(preview, site, group, total):
    page = preview.page
    timeout = preview.wait_ms
    expect(page).to_have_url(preview.url + CLIENTS, timeout=timeout)
    expect(page.get_by_role("combobox", name="사업장", exact=True)).to_have_value(site, timeout=timeout)
    expect(page.get_by_role("combobox", name="그룹", exact=True)).to_have_value(group, timeout=timeout)
    expect(page.get_by_role("combobox", name="OS", exact=True)).to_have_value("", timeout=timeout)
    expect(preview.by("search")).to_have_value("", timeout=timeout)
    expect(page.get_by_role("button", name=re.compile("^전체 등록"))).to_have_attribute(
        "aria-pressed", "true", timeout=timeout)
    result = page.get_by_role("status").filter(has_text="조회 결과").locator("span").first
    expect(result).to_have_text(re.compile(r"^조회 결과\s*" + number(total) + r"대$"), timeout=timeout)
    expect(preview.by("selection-total")).to_have_text("전체 0대 선택", timeout=timeout)
    preview.rows(50)
    expect(preview.by("previous")).to_be_disabled(timeout=timeout)
    expect(preview.by("device-row").get_by_role("checkbox", checked=True)).to_have_count(0, timeout=timeout)
    preview.hidden("detail")
    preview.layout()


def check_organization(preview):
    page = preview.page
    timeout = preview.wait_ms
    page.goto(preview.url + CLIENTS, wait_until="load")
    preview.select("session", "viewer")
    preview.rows(50)
    preview.hash(ORGANIZATION)
    expect(page).to_have_url(preview.url + ORGANIZATION, timeout=timeout)
    preview.hidden("organization", "nav-organization", "browse-site", "browse-group")

    preview.select("session", "admin")
    preview.by("nav-clients").click()
    check_list(preview, "", "", 1212)
    preview.by("next").click()
    expect(preview.by("previous")).to_be_enabled(timeout=timeout)
    preview.by("device-row").first.get_by_role("checkbox").check()

    preview.by("nav-organization").click()
    preview.visible("organization")
    preview.layout()

    for kind, scope_id, group, total in (
        ("site", SITE, "", 404),
        ("group", GROUP, GROUP, 184),
    ):
        opener = preview.by(f"browse-{kind}").and_(page.locator(f'[data-scope-id="{scope_id}"]'))
        expect(opener).to_be_visible(timeout=timeout)
        expect(opener).to_be_enabled(timeout=timeout)
        if preview.profile == "mobile":
            opener.tap()
        else:
            opener.focus()
            expect(opener).to_be_focused(timeout=timeout)
            opener.press("Enter")
            expect(page.get_by_role("heading", level=1, name="클라이언트", exact=True)).to_be_focused(
                timeout=timeout)

        check_list(preview, SITE, group, total)
        expect(preview.by("device-row").filter(
            has=page.get_by_text("primary-installation-0001", exact=True))).to_be_visible(timeout=timeout)
        expect(preview.by("device-row").filter(
            has=page.get_by_text("primary-installation-0002", exact=True))).to_have_count(0, timeout=timeout)
        other_group = preview.by("device-row").filter(
            has=page.get_by_text("primary-installation-0004", exact=True))
        if group:
            expect(other_group).to_have_count(0, timeout=timeout)
        else:
            expect(other_group).to_be_visible(timeout=timeout)
        assert not page.evaluate(
            """ids => ids.some(id => JSON.stringify([
                history.state, Object.entries(localStorage), Object.entries(sessionStorage),
            ]).includes(id))""",
            [SITE, GROUP],
        ), "탐색 범위가 브라우저 기록 또는 저장소에 남았습니다."

        if kind == "site":
            preview.by("status-normal").click()
            expect(preview.by("status-normal")).to_have_attribute("aria-pressed", "true", timeout=timeout)
            page.get_by_role("combobox", name="OS", exact=True).select_option("windows")
            preview.by("search").fill("공용 운영 단말")

        page.go_back()
        expect(page).to_have_url(preview.url + ORGANIZATION, timeout=timeout)
        preview.visible("organization")
        expect(opener).to_be_visible(timeout=timeout)
        preview.layout()

    preview.by("nav-clients").click()
    check_list(preview, "", "", 1212)


def main():
    parser = argparse.ArgumentParser(description="조직 콘솔 사업장·그룹 탐색 브라우저 검증")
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
                        check_organization(preview)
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
