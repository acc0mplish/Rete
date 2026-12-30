"""Synthetic peer replies and independent expectations for the production overlay."""

import json
from dataclasses import dataclass

from playwright.async_api import expect


@dataclass(frozen=True)
class Case:
    lang: str
    problem: dict
    text: str
    heading: str
    reconnect: str | None


NEWER = {"kind": "peerIncompatible", "peer": 2, "ours": 1}
OLDER = {"kind": "peerIncompatible", "peer": 1, "ours": 2}
UNKNOWN = {"kind": "failed", "detail": "synthetic failure"}

CASES = (
    Case("en", NEWER,
         "Incompatible with the remote computer: it's newer, please update Rete on this computer",
         "Connection lost", "Reconnect"),
    Case("en", OLDER,
         "Incompatible with the remote computer: it's older, ask its user to update Rete",
         "Connection lost", "Reconnect"),
    Case("ko", NEWER,
         "원격 컴퓨터의 버전이 더 높아 연결할 수 없습니다. 이 컴퓨터의 Rete를 업데이트하세요.",
         "연결 끊김", "다시 연결"),
    Case("ko", OLDER,
         "원격 컴퓨터의 버전이 낮아 연결할 수 없습니다. 상대에게 Rete 업데이트를 요청하세요.",
         "연결 끊김", "다시 연결"),
    Case("en", UNKNOWN, "Error: synthetic failure", "Reconnecting…", None),
    Case("ko", UNKNOWN, "오류 · synthetic failure", "다시 연결 중…", None),
)


async def read_frame(page):
    wire = await page.evaluate("fixture.nextFrame()")
    assert isinstance(wire, str), "Unexpected binary dispatch"
    frame = json.loads(wire)
    assert isinstance(frame, dict), frame
    return frame


async def reject_connect(page, problem, attempt):
    frame = await read_frame(page)
    expected = {
        "cmd": "connect", "id": attempt, "ch": attempt, "code": "123456",
        "terminal": True, "audio": False, "clipboard": False,
        "resume": None, "hostKey": None, "pairing": None,
    }
    assert {key: frame[key] for key in expected} == expected, frame
    await page.evaluate("([id, problem]) => fixture.reply(id, problem)", [frame["id"], problem])


async def verify_overlay(page, case, retries):
    overlay = page.locator(".stage-overlay")
    await expect(overlay.get_by_role("heading" if case.reconnect else "status")).to_have_text(case.heading)
    await expect(overlay.locator("p.muted").first).to_have_text(case.text)
    snapshot = await page.evaluate("fixture.snapshot()")
    assert snapshot == {
        "state": "closed" if case.reconnect else "reconnecting",
        "sid": None,
        "retries": retries,
        "reason": case.problem,
        "classification": "version" if case.reconnect else "unknown",
    }


async def exercise(page, case):
    await page.evaluate("lang => fixture.start(lang)", case.lang)
    await expect(page.locator("html")).to_have_attribute("lang", case.lang)
    await reject_connect(page, case.problem, 1)
    await verify_overlay(page, case, 0 if case.reconnect else 1)

    if case.reconnect:
        button = page.get_by_role("button", name=case.reconnect, exact=True)
        await expect(button).to_be_enabled()
        # Heartbeats fence the Worker queue after the retry windows.
        await page.clock.run_for(8_000)
        for call_id in range(2, 6):
            frame = await read_frame(page)
            assert frame == {"cmd": "ping", "id": call_id}, frame
        await verify_overlay(page, case, 0)
    else:
        await expect(page.locator(".stage-overlay button[type=submit]")).to_have_count(0)
        await page.clock.run_for(1_000)
        await reject_connect(page, case.problem, 2)
        await expect(page.locator(".stage-overlay p.small")).to_have_text(
            "Attempt 2" if case.lang == "en" else "시도 2"
        )
        await verify_overlay(page, case, 2)

    remaining = await page.evaluate("fixture.dispose()")
    assert remaining == []
