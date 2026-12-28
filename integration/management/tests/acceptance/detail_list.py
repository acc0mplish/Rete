"""Check list paging and detail return in the synthetic scale console."""

from urllib.parse import parse_qs, urlsplit

from check import API, require
from fleet_scale import ORIGIN, PAGE_SIZE, SYNTHETIC_DEVICES
from tags import device_row


SEARCH = "Scale Device"
LIST_PATH = API + "/clients"


def matches_get(response, path):
    return response.request.method == "GET" and urlsplit(response.url).path == path


def checked_body(response, path, revision):
    for url in (response.request.url, response.url):
        parts = urlsplit(url)
        require(f"{parts.scheme}://{parts.netloc}" == ORIGIN and parts.path == path,
                "unexpected management GET origin or path")
    require(response.request.method == "GET" and response.status == 200,
            "management GET did not return HTTP 200")
    require(response.request.header_value("X-Rete-Scope-Revision") == revision,
            "management GET request scope revision mismatch")
    body = response.json()
    require(body["scopeRevision"] == revision, "management GET response scope revision mismatch")
    return body


def fixture_rows(number):
    start = (number - 1) * PAGE_SIZE + 1
    return [(f"scale-{index:04d}", f"{SEARCH} {index:04d}")
            for index in range(start, start + PAGE_SIZE)]


def verify_list(page, expect, number, devices):
    expect(page.get_by_test_id("search")).to_have_value(SEARCH)
    pagination = page.get_by_role("navigation", name="클라이언트 목록 페이지", exact=True)
    expect(pagination.locator('[aria-current="page"]')).to_have_text(f"{number} 페이지")
    expect(page.get_by_text(f"조회 결과 {SYNTHETIC_DEVICES:,}대", exact=True)).to_be_visible()
    rows = page.get_by_test_id("device-row")
    expect(rows).to_have_count(PAGE_SIZE)
    openers = rows.get_by_test_id("open-device")
    expect(openers).to_have_text([name for _, name in devices])
    labels = openers.evaluate_all("(buttons) => buttons.map(button => button.getAttribute('aria-label'))")
    require(labels == [f"{name} ({device_id}) 상세 열기" for device_id, name in devices],
            "visible device IDs or order mismatch")


def load_page(page, expect, revision, action, number, cursor):
    def listing(response):
        return matches_get(response, LIST_PATH) and (
            parse_qs(urlsplit(response.url).query).get("q") == [SEARCH]
        )

    with page.expect_response(listing) as pending:
        action()
    response = pending.value
    body = checked_body(response, LIST_PATH, revision)
    for url in (response.request.url, response.url):
        query = parse_qs(urlsplit(url).query, keep_blank_values=True)
        require(query.get("q") == [SEARCH] and query.get("limit") == [str(PAGE_SIZE)],
                "unexpected list search or page size")
        require(query.get("cursor") == (None if cursor is None else [cursor]),
                "list did not use the expected cursor")
    require(body["total"] == SYNTHETIC_DEVICES, "unexpected filtered result count")
    devices = [(item["id"], item["name"]) for item in body["items"]]
    require(devices == fixture_rows(number), "unexpected synthetic page IDs or order")
    next_cursor = body["nextCursor"]
    require(isinstance(next_cursor, str) and next_cursor.strip() and next_cursor != cursor,
            "missing or repeated next cursor")
    verify_list(page, expect, number, devices)
    return next_cursor


def verify_selection(page, expect, selected):
    rows = page.get_by_test_id("device-row")
    expect(rows.locator('input[type="checkbox"]:checked')).to_have_count(1)
    expect(device_row(page, selected).get_by_role("checkbox")).to_be_checked()
    expect(page.get_by_test_id("selection-total")).to_have_text("전체 1대 선택")
    expect(page.get_by_text("현재 페이지에서 1대 선택", exact=True)).to_be_visible()


def prepare(page, expect, revision):
    search = page.get_by_test_id("search")
    next_button = page.get_by_test_id("next")
    cursor = load_page(page, expect, revision, lambda: search.fill(SEARCH), 1, None)
    load_page(page, expect, revision, next_button.click, 2, cursor)
    devices = fixture_rows(2)
    middle = len(devices) // 2
    first, second = devices[middle][0], devices[middle + 1][0]
    device_row(page, second).get_by_role("checkbox").check()
    verify_selection(page, expect, second)
    return first, second


def verify_return(page, expect, first, second, revision):
    devices = fixture_rows(2)
    verify_list(page, expect, 2, devices)
    verify_selection(page, expect, second)
    detail = page.get_by_test_id("detail")
    expect(detail).to_have_count(0)
    opener = device_row(page, first).get_by_test_id("open-device")
    scroll = opener.evaluate("""button => {
        button.scrollIntoView({block: "center", inline: "nearest", behavior: "instant"});
        return window.scrollY;
    }""")
    require(scroll > 0, "detail must open from a scrolled list")

    path = f"{LIST_PATH}/{first}"
    with page.expect_response(lambda response: matches_get(response, path)) as pending:
        opener.click()
    device = checked_body(pending.value, path, revision)["device"]
    require(device["id"] == first and device["name"] == dict(devices)[first],
            "unexpected detail device identity")
    expect(detail.get_by_role("heading", name=device["name"], exact=True, level=2)).to_be_visible()
    detail.get_by_test_id("close-detail").click()

    expect(detail).to_have_count(0)
    verify_list(page, expect, 2, devices)
    verify_selection(page, expect, second)
    expect(opener).to_be_focused()
    page.wait_for_function("y => window.scrollY > 0 && Math.abs(window.scrollY - y) <= 2", arg=scroll)
