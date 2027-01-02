"""Disposable console member expiry regression (#198): read-only access.list probe."""
import json
import re
import time
from urllib.parse import urlsplit

from check import require

CONSOLE_PATH = "/api/management/console"
ROUTE = "**/api/management/console"
LABEL_SUFFIX = " (expired)"
ROLE_DISABLED = re.compile(r"^(?:Disabled|비활성)$")
NO_ACCESS = re.compile(r"^(?:No access|접근 없음)$")
EDIT_CTA = re.compile(r"^(?:Edit|편집)$")


def check_member_expiry(page, origin, expect):
    assert origin == "https://console.localhost:30443", "unexpected console origin"
    state, held = {}, []
    counts = {"access.list": 0, "active": 0, "expired": 0}
    released = False

    def target_row(name):
        return page.locator(".ap-table tbody tr").filter(
            has=page.locator(".ap-name").filter(
                has_text=re.compile(rf"^{re.escape(name)}$"),
            ),
        )

    def handler(route):
        request = route.request
        parts = urlsplit(request.url)
        request_body = None
        if (
            request.method == "POST"
            and f"{parts.scheme}://{parts.netloc}" == origin
            and parts.path == CONSOLE_PATH
        ):
            request_body = request.post_data_json
        if not isinstance(request_body, dict) or request_body.get("action") != "access.list":
            route.continue_()
            return
        counts["access.list"] += 1
        epoch_ms, mono = time.time() * 1000, time.monotonic() * 1000
        response = route.fetch()
        require(response.status == 200, "access.list response invalid")
        body = response.json()
        data = body.get("data") if isinstance(body, dict) else None
        require(isinstance(data, dict) and isinstance(data.get("members"), list),
                "access.list response invalid")
        members = data["members"]
        if "deadline" not in state:
            index = next((i for i, member in enumerate(members)
                          if isinstance(member, dict) and member.get("id") == "m2"), None)
            require(index is not None, "m2 viewer fixture missing")
            base = members[index]
            require(base.get("role") == "viewer", "m2 is not a nonadmin viewer")
            label = base.get("label")
            require(isinstance(label, str) and bool(label.strip()), "m2 fixture has no label")
            label = label.strip()
            expired_label = label + LABEL_SUFFIX
            require(label in expired_label and expired_label != label,
                    "expired response label must preserve the original label")
            state.update(base=base, label=label, expired_label=expired_label,
                         deadline=epoch_ms + 3200, deadline_mono=mono + 3200)
        expired = epoch_ms >= state["deadline"]
        counts["expired" if expired else "active"] += 1
        assignment = {
            "configuredSites": ["s1"],
            "until": state["deadline"],
            "devices": [],
            "pendingRevocation": False,
        }
        if expired:
            assignment.update(role="disabled", sites=[], grants=[])
        else:
            assignment.update(role="delegate", sites=["s1"], grants=["reports"])
        index = next(
            (i for i, member in enumerate(members)
             if isinstance(member, dict) and member.get("id") == "m2"),
            None,
        )
        require(index is not None, "m2 viewer fixture missing from re-read")
        updated = {**state["base"], **assignment}
        if expired:
            updated["label"] = state["expired_label"]
        members[index] = updated
        skip = ("content-encoding", "content-length", "transfer-encoding", "content-type")
        headers = {k: v for k, v in response.headers.items() if k.lower() not in skip}
        headers["content-type"] = "application/json"
        payload = json.dumps(body).encode("utf-8")
        if expired and not released:
            held.append(dict(
                route=route,
                status=response.status,
                headers=headers,
                body=payload,
                delay=mono - state["deadline_mono"],
            ))
            return
        route.fulfill(status=response.status, headers=headers, body=payload)

    def release_held():
        nonlocal released
        released = True
        while held:
            item = held.pop(0)
            item["route"].fulfill(
                status=item["status"],
                headers=item["headers"],
                body=item["body"],
            )

    page.route(ROUTE, handler)
    try:
        page.goto(origin + "/#/console/members")
        expect(page.locator(".ap-table tbody tr").first).to_be_visible(timeout=10000)
        require("deadline" in state, "initial access.list was not observed")
        row = target_row(state["label"])
        expect(row).to_have_count(1, timeout=5000)
        chips = row.locator(".ap-col-access .ap-chip")
        expect(chips.first).to_be_visible(timeout=5000)
        wait_ms = max(1000, state["deadline_mono"] + 3000 - time.monotonic() * 1000)
        expect(chips).to_have_count(0, timeout=wait_ms)
        limit = state["deadline_mono"] + 3000
        while not held and time.monotonic() * 1000 < limit:
            page.wait_for_timeout(25)
        require(bool(held), "expired access.list was not automatically re-read")
        require(
            0 <= held[0]["delay"] <= 2500,
            "expired access.list re-read was outside 2500ms of deadline",
        )
        require(len(held) == 1 and counts["expired"] == 1,
                "expired access.list was automatically re-read more than once")
        release_held()
        expect(chips).to_have_count(0, timeout=5000)
        final_row = target_row(state["expired_label"])
        expect(final_row).to_have_count(1, timeout=5000)
        expect(final_row).to_be_visible(timeout=5000)
        require(final_row.locator(".ap-name").text_content() == state["expired_label"],
                "target row did not render the expired response label")
        expect(target_row(state["label"])).to_have_count(0, timeout=5000)
        expect(final_row.locator(".ap-col-role .ap-role")).to_have_count(1, timeout=5000)
        role_chip = final_row.locator(".ap-col-role .ap-role-disabled")
        expect(role_chip).to_be_visible(timeout=5000)
        expect(role_chip).to_have_text(ROLE_DISABLED)
        expect(final_row.locator(".ap-col-access .ap-chip")).to_have_count(0, timeout=5000)
        expect(final_row.locator(".ap-col-access .ap-pill")).to_have_count(0, timeout=5000)
        access_note = final_row.locator(".ap-col-access .ap-muted")
        expect(access_note).to_have_count(1, timeout=5000)
        expect(access_note).to_have_text(NO_ACCESS)
        cta = final_row.locator(".ap-col-edit .ap-edit-btn")
        expect(cta).to_be_visible(timeout=5000)
        expect(cta).to_be_enabled(timeout=5000)
        expect(cta).to_have_text(EDIT_CTA)
        expect(cta).to_have_attribute(
            "aria-label",
            re.compile(
                rf"^(?:Edit access for {re.escape(state['expired_label'])}"
                rf"|{re.escape(state['expired_label'])} 접근 권한 편집)$"
            ),
        )
        expect(cta).to_have_attribute("aria-haspopup", "dialog")
        expect(cta).to_have_attribute("aria-expanded", "false")
        require(cta.get_attribute("aria-controls") is None,
                "disabled member edit CTA still claims an open drawer")
        settle_limit = state["deadline_mono"] + 3000
        while time.monotonic() * 1000 < settle_limit:
            page.wait_for_timeout(25)
        require(counts["expired"] == 1 and not held,
                "expired access.list re-read fired more than once")
    finally:
        try:
            release_held()
        finally:
            page.unroute(ROUTE, handler)
    return counts
