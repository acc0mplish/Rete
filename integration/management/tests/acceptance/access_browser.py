"""Browser checks for the PRD-180 role swap."""

from contextlib import contextmanager

from playwright.sync_api import expect

from check import DEVICES, api, inventory, require, sign_in


VIEWPORT = {"width": 390, "height": 844}


@contextmanager
def browser_step(label):
    try:
        yield
    except Exception:
        # Playwright diagnostics can contain URLs, headers, or page content.
        raise RuntimeError(label) from None


def check_inventory(page, role, revision, ids):
    inventory(page, revision, ids)
    rows = page.get_by_test_id("device-row")
    expect(rows).to_have_count(len(ids))
    for device_id in ids:
        expect(rows.filter(has_text=DEVICES[device_id])).to_be_visible()

    menu = page.get_by_test_id("nav-organization")
    if role == "admin":
        expect(menu).to_be_visible()
    else:
        expect(menu).to_have_count(0)


def revision_for(page, role):
    session = api(page, "/me")
    require(
        session["principal"]["role"] == role
        and session["permissions"]["organization"] is (role == "admin"),
        "역할 또는 조직 메뉴 권한 불일치",
    )
    revision = session["scopeRevision"]
    require(isinstance(revision, str) and revision, "권한 리비전 누락")
    return revision


def check_member_scopes(page, revision, roles):
    result = api(page, "/member-scopes", revision=revision)
    items = result["items"]
    require(
        result["scopeRevision"] == revision
        and result["nextCursor"] is None
        and all(result[key] is None for key in ("role", "siteId", "member"))
        and result["counts"] == {"admin": 1, "viewer": 1}
        and len(items) == 2
        and {item["id"]: (item["role"], item["siteIds"]) for item in items} == roles,
        "전체 구성원 범위 불일치",
    )


def before(browser, origin):
    with browser_step("역할 변경 전 u1 로그인 또는 목록 검사 실패"):
        context = browser.new_context(viewport=VIEWPORT)
        page = context.new_page()
        sign_in(page, origin, "u1")
        revision = revision_for(page, "admin")
        check_inventory(page, "admin", revision, DEVICES)

    with browser_step("역할 변경 전 관리자 구성원 범위 검사 실패"):
        check_member_scopes(page, revision, {
            "m1": ("admin", None),
            "m2": ("viewer", ["s1"]),
        })
    return page, revision


def after(browser, page, origin, old_revision):
    with browser_step("재시작 후 기존 세션 거부 검사 실패"):
        require(
            any(cookie["name"] == "__Host-rete-session" for cookie in page.context.cookies(origin)),
            "기존 세션 쿠키 누락",
        )
        api(page, "/me", 401)
        api(page, "/member-scopes", 401, old_revision)

    with browser_step("u1 재로그인 또는 권한 축소 검사 실패"):
        sign_in(page, origin, "u1")
        revision = revision_for(page, "viewer")
        require(revision != old_revision, "기존 권한 리비전 재사용")
        api(page, "/clients", 403, old_revision)
        api(page, "/member-scopes", 403, revision)
        check_inventory(page, "viewer", revision, {"pc1"})
        api(page, "/clients/pc2", 404, revision)

    with browser_step("u2 관리자 승격 또는 구성원 범위 검사 실패"):
        with browser.new_context(viewport=VIEWPORT) as context:
            admin = context.new_page()
            sign_in(admin, origin, "u2")
            revision = revision_for(admin, "admin")
            check_inventory(admin, "admin", revision, DEVICES)
            check_member_scopes(admin, revision, {
                "m1": ("viewer", ["s1"]),
                "m2": ("admin", None),
            })
