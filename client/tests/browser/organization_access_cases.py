"""Browser assertions for the synthetic organization access review."""

from playwright.sync_api import expect


ROWS = ("Member Alpha", "Member Beta", "Member Gamma")
SESSIONS = ("role", "permission", "principal", "revision", "organization")
REJECTIONS = (
    "empty", "forged", "extra", "scope", "times", "zeroTime", "stringTime", "fractional", "id",
    "rows", "role", "count", "label", "permission", "unknownPermission", "future", "rowExtra",
)
COPY = {
    "en": {
        "roles": ("Administrator", "Viewer"), "scopes": ("Sites", "Groups"),
        "permissions": ("Read members", "Release policies", "Export", "Read devices"),
        "allowed": "Allowed permissions", "search": "Search principals or permissions", "role": "Role",
        "fresh": "Directory sync current", "stale": "Directory sync older than 5 minutes",
        "login": "Your session expired. Sign in again.",
        "changed": "Review scope changed. Review rows are hidden.",
        "denied": "Access review unavailable.", "expired": "Review verification expired. Review rows are hidden.",
        "empty": "No principals match.", "read_only": "Read-only review",
        "unavailable": "Actions unavailable while directory sync is stale",
    },
    "ko": {
        "roles": ("관리자", "조회자"), "scopes": ("사업장", "그룹"),
        "permissions": ("구성원 조회", "정책 릴리스", "내보내기", "기기 조회"),
        "allowed": "허용된 권한", "search": "구성원 또는 권한 검색", "role": "역할",
        "fresh": "디렉터리 동기화 최신", "stale": "디렉터리 동기화 후 5분 초과",
        "login": "로그인 세션이 만료되었습니다. 다시 로그인해 주세요.",
        "changed": "검토 범위가 변경되어 구성원 목록을 숨겼습니다.",
        "denied": "접근 권한을 검토할 수 없습니다.", "expired": "검토 확인이 만료되어 구성원 목록을 숨겼습니다.",
        "empty": "조건에 맞는 구성원이 없습니다.", "read_only": "읽기 전용 검토",
        "unavailable": "동기화가 지연되어 작업을 실행할 수 없습니다.",
    },
}


def check_panel(page, lang):
    copy = COPY[lang]
    root = page.get_by_test_id("organization-access")
    rows = root.get_by_test_id("organization-access-row")
    status = root.get_by_test_id("organization-access-status")
    actions = root.get_by_test_id("organization-access-actions")
    search = root.get_by_role("searchbox", name=copy["search"], exact=True)
    role = root.get_by_role("combobox", name=copy["role"], exact=True)
    read_members, release, export, read_devices = copy["permissions"]
    sites, groups = copy["scopes"]

    def run(action, arg=None, *, hides_rows=False):
        return page.evaluate("""([action, arg, hidesRows]) => {
            const result = window.organizationAccessFixture[action](arg);
            if (hidesRows && document.querySelector('[data-testid="organization-access-row"]')) {
                throw new Error("Synthetic review rows survived the render");
            }
            return result;
        }""", [action, arg, hides_rows])

    def state(name):
        expect(root).to_be_visible()
        expect(status).to_have_attribute("data-state", name)
        expect(status).to_have_text(copy[name])

    def no_row_details(names, permissions, counts):
        for name in names:
            expect(page.get_by_text(name, exact=True)).to_have_count(0)
        for label in permissions:
            expect(root.get_by_text(label, exact=True)).to_have_count(0)
        for site_count, group_count in counts:
            scope = f"{sites} {site_count} · {groups} {group_count}"
            expect(root.get_by_text(scope, exact=True)).to_have_count(0)

    def no_rows():
        for part in ("row", "rows", "search", "role"):
            expect(page.get_by_test_id(f"organization-access-{part}")).to_have_count(0)
        expect(search).to_have_count(0)
        expect(role).to_have_count(0)
        no_row_details(ROWS, copy["permissions"], ((137, 211), (149, 173), (131, 139)))

    def row(index, member, role_index, site_count, group_count, permissions):
        entry = rows.nth(index)
        expect(entry.get_by_text(member, exact=True)).to_be_visible()
        expect(entry.get_by_text(copy["roles"][role_index], exact=True)).to_be_visible()
        expect(entry.get_by_text(f"{sites} {site_count} · {groups} {group_count}", exact=True)).to_be_visible()
        items = entry.get_by_role("list", name=copy["allowed"]).get_by_role("listitem")
        expect(items).to_have_text(permissions, use_inner_text=True)
        for item in items.all():
            expect(item).to_be_visible()

    def base_rows():
        expect(rows).to_have_count(2)
        row(0, ROWS[0], 0, 137, 211, [read_members, release])
        row(1, ROWS[1], 1, 149, 173, [export])

    def rebound(replacement=False):
        run("freshRead", replacement)
        state("fresh")
        expect(search).to_have_value("")
        expect(role).to_have_value("")
        expect(rows).to_have_count(1)
        row(0, ROWS[2], 0, 131, 139, [read_devices])
        no_row_details(ROWS[:2], (read_members, release, export), ((137, 211), (149, 173)))

    state("fresh")
    expect(page.locator("#root")).not_to_contain_text("unrelated-sentinel")
    base_rows()
    expect(actions).to_have_text(copy["read_only"])
    controls = root.locator(
        "button, a, input, select, textarea, form, [role=button], [contenteditable], [tabindex]"
    )
    expect(controls).to_have_count(2)
    expect(search).to_be_visible()
    expect(role).to_be_visible()

    search.focus()
    page.keyboard.insert_text(release)
    expect(rows).to_have_count(1)
    row(0, ROWS[0], 0, 137, 211, [read_members, release])
    page.keyboard.press("Tab")
    expect(role).to_be_focused()
    role.select_option(value="viewer")
    expect(role).to_have_value("viewer")
    expect(rows).to_have_count(0)
    expect(root.get_by_test_id("organization-access-empty")).to_have_text(copy["empty"])
    search.press("ControlOrMeta+A")
    search.press("Backspace")
    expect(rows).to_have_count(1)
    row(0, ROWS[1], 1, 149, 173, [export])
    role.select_option(value="")
    base_rows()

    for action in SESSIONS:
        run("fresh")
        base_rows()
        run("change", action, hides_rows=True)
        no_rows()
        if action in ("role", "permission"):
            expect(root).to_have_count(0)
        else:
            state("changed")
    for name in REJECTIONS:
        run("fresh")
        base_rows()
        run("reject", name, hides_rows=True)
        no_rows()
        state("changed" if name == "scope" else "denied")
    if not run("maxRows"):
        raise AssertionError("200 rows were rejected")

    run("fresh")
    if lang == "ko":
        run("refresh", hides_rows=True)
        no_rows()
        expect(root).to_have_count(0)
        run("fresh")
        base_rows()

    run("removed")
    state("fresh")
    expect(rows).to_have_count(1)
    row(0, ROWS[1], 1, 149, 173, [export])
    no_row_details(ROWS[:1], (read_members, release), ((137, 211),))
    run("fresh")
    base_rows()
    search.focus()
    page.keyboard.insert_text(release)
    expect(rows).to_have_count(1)
    rebound()

    run("fresh")
    # The directory started 10 seconds old and the verification 1 second old.
    page.clock.run_for(290_000)
    state("fresh")
    base_rows()
    page.clock.run_for(1)
    state("stale")
    expect(actions).to_have_text(copy["unavailable"])
    base_rows()
    page.clock.run_for(8_999)
    state("stale")
    base_rows()
    page.clock.run_for(1)
    state("expired")
    no_rows()
    rebound()
    run("absent", hides_rows=True)
    expect(root).to_have_count(0)
    for code, expected in ((403, "denied"), (401, "login")):
        run("current")
        base_rows()
        run("auth", code, hides_rows=True)
        state(expected)
        no_rows()
        expect(controls).to_have_count(0)
        expect(actions).to_have_count(0)
    run("current", hides_rows=True)
    state("login")
    for name in ("role", "permission"):
        run("hidden", name, hides_rows=True)
        expect(root).to_have_count(0)
    rebound(True)
