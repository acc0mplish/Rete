"""Synthetic PRD-595 flows driven by check_audit_row_search.py."""

import json
from urllib.parse import parse_qsl, urlsplit

from playwright.async_api import expect

API = "/api/management"
DEVICE, SITE, TEAM, SCOPE = "fixture-device", "fixture-site", "fixture-team", "fixture-scope"
PRIVATE = "private-audit-fixture-marker"
EVENTS = (
    (0, "terminal", 255), (1, "terminal", 255),
    (8, "files.manager", 255), (8, "net.port-forward", 255), (8, "terminal", 255),
    (2, "files.manager", 5), (6, "", 255), (7, "ui.branding", 6), (9, "", 255),
    (3, "", 255),
)


def history(generation, action):
    grant = dict(id=DEVICE, siteId=SITE, teamId=TEAM, generation=generation,
                 grantId=f"00000000-0000-4000-8000-{generation:012d}",
                 expiresAt="2026-01-01T01:00:00.000Z")
    at = "2026-01-01T00:00:00.000Z" if action == "share" else "2026-01-01T00:30:00.000Z"
    return dict(grant, action=action, recordedAt=at, actor="self" if action == "share" else "admin")


async def check_categories(context, origin):
    generation = 2
    mode = "valid"
    requests, failures, issued = [], [], {}
    active_preview = None
    ledger = [history(2, "revoke"), history(2, "share"), history(1, "share")]

    async def restrict(route):
        nonlocal active_preview
        request = route.request
        url = urlsplit(request.url)
        if f"{url.scheme}://{url.netloc}" != origin:
            failures.append("Unexpected origin")
            await route.abort()
            return
        method, path = request.method, url.path
        if method == "GET" and not url.query and path in {
            "/", "/fixture.js", "/fixture.css", "/fixture.webp", "/favicon.svg",
        }:
            await route.continue_()
            return
        if (method, path) not in {("POST", API + "/audit-preview"), ("POST", API + "/audit-export"),
                                  ("GET", API + "/team-book-audit")}:
            failures.append(f"Unexpected request {method} {path}")
            await route.abort()
            return
        assert request.headers["x-rete-scope-revision"] == SCOPE
        requests.append(path)
        if path == API + "/audit-preview":
            body = request.post_data_json
            assert set(body) == {"id", "generation", "from", "until"}
            assert (body["id"], body["generation"], body["until"] - body["from"]) == (DEVICE, generation, 86_400_000)
            preview_id = f"00000000-0000-4000-8000-{len(issued) + 1:012d}"
            issued[preview_id] = [
                dict(source="device", sequence=index, receivedAt=body["from"], timestamp=0,
                     event=event, module=module, reason=reason)
                for index, (event, module, reason) in enumerate(EVENTS, 1)
            ]
            active_preview = preview_id
            await route.fulfill(json=dict(previewId=preview_id, rows=issued[preview_id]))
        elif path == API + "/audit-export":
            assert active_preview is not None and request.post_data_json == {"previewId": active_preview}
            exported = issued[active_preview]
            active_preview = None
            await route.fulfill(json=dict(version=1, rows=exported))
        else:
            pairs = parse_qsl(url.query, keep_blank_values=True)
            params = dict(pairs)
            assert len(pairs) == len(params) and params.pop("device") == DEVICE
            action = params.pop("action", None)
            selected = params.pop("generation", None)
            assert not params and action in (None, "share", "revoke")
            if action is not None:
                assert selected == str(generation)
            items = [row for row in ledger if (action is None or row["action"] == action)
                     and (selected is None or str(row["generation"]) == selected)]
            body = dict(scopeRevision=SCOPE, device=DEVICE, team=None, action=action, nextCursor=None)
            if selected is not None:
                body["generation"] = int(selected)
            if mode == "wrong-generation":
                items = [history(1, action)]
            elif mode == "private":
                items = [dict(items[0], actorId=PRIVATE)]
            if mode == "denied":
                await route.fulfill(status=403, json={"code": "forbidden"})
            else:
                await route.fulfill(json=dict(body, total=len(items), items=items))

    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()

    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))
    await page.goto(origin + "/#/manage/clients/" + DEVICE)
    await page.evaluate("options => auditRowFixture.render(options)", {"teamAudit": True})
    dialog = page.locator("dialog.rete-ms-detail")
    preview = dialog.get_by_test_id("audit-preview-rows")
    category = dialog.get_by_test_id("audit-category")
    load = dialog.get_by_test_id("audit-preview-load")
    save = dialog.get_by_test_id("audit-export-download")
    await load.click()
    for value, sequences in (
        ("session", [1, 2]), ("file", [3]), ("port", [4]), ("security", [6, 7, 8, 9]),
    ):
        await category.select_option(value)
        await expect(preview.locator("li > dl > div:nth-child(2) > dd")).to_have_text(list(map(str, sequences)))
    assert requests == [API + "/audit-preview"]
    first_preview = active_preview

    team = dialog.get_by_role("region", name="팀 주소록 공유 이력")
    rows = team.get_by_test_id("team-audit-row")
    toggle = team.get_by_test_id("team-audit-toggle")
    apply = team.get_by_test_id("team-audit-apply")
    action = team.get_by_test_id("team-audit-action")
    await toggle.click()
    await expect(rows).to_have_count(3)
    await team.get_by_test_id("team-audit-current").click()
    for value, label, actor in (("share", "공유", "본인"), ("revoke", "회수", "다른 관리자")):
        await action.select_option(value)
        await expect(rows).to_have_count(0)
        await apply.click()
        await expect(rows.locator("strong")).to_have_text([label])
        await expect(rows).to_contain_text(f"세대 {generation}")
        await expect(rows).to_contain_text(actor)
        await expect(preview.locator("li")).to_have_count(4)
        await expect(preview).not_to_contain_text(actor)
    assert await dialog.evaluate("""node => innerWidth === 320 &&
        node.scrollWidth <= node.clientWidth + 1 &&
        [...node.querySelectorAll("select")].filter(select => select.getClientRects().length)
          .every(select => select.getBoundingClientRect().right <= 321)""")
    assert first_preview is not None and active_preview == first_preview
    async with page.expect_download() as saved:
        await save.click()
    assert json.loads((await (await saved.value).path()).read_text()) == {
        "version": 1, "rows": issued[first_preview],
    }
    assert active_preview is None
    for consumed in (preview, category, save):
        await expect(consumed).to_have_count(0)
    for invalid in ("private", "wrong-generation"):
        mode = invalid
        await team.get_by_test_id("team-audit-refresh").click()
        await expect(team.get_by_role("alert")).to_be_visible()
        await expect(rows).to_have_count(0)
        await expect(dialog).not_to_contain_text(PRIVATE)
    mode = "valid"
    generation = 3
    await page.evaluate("options => auditRowFixture.render(options)", {"teamAudit": True, "generation": generation})
    await expect(category).to_have_count(0)
    await expect(toggle).to_have_attribute("aria-expanded", "false")
    await toggle.click()
    await team.get_by_test_id("team-audit-current").click()
    await expect(team.get_by_test_id("team-audit-generation")).to_have_value(str(generation))
    await action.select_option("share")
    await apply.click()
    await expect(team.get_by_role("status")).to_have_text("조건에 맞는 기록이 없습니다.")
    await expect(rows).to_have_count(0)
    await load.click()
    await expect(category).to_have_value("*")
    await expect(preview.locator("li")).to_have_count(len(EVENTS))
    assert active_preview is not None and active_preview != first_preview
    await expect(save).to_be_enabled()
    mode = "denied"
    await team.get_by_test_id("team-audit-refresh").click()
    await expect(toggle).to_have_count(0)
    await expect(preview).to_have_count(0)
    assert not failures, failures
