"""Assertions at the rendered controls, media API and outgoing command boundaries."""

import re

from playwright.async_api import expect

FIXTURE = "window.webCapability"


async def snapshot(page):
    state = await page.evaluate(f"{FIXTURE}.read()")
    assert not state["errors"], state["errors"]
    return state


def commands(state, cmd):
    return [request for request in state["requests"] if request["cmd"] == cmd]


def pad_events(state):
    return [
        event
        for request in commands(state, "input") if request["sid"] == 1
        for event in request["events"] if event["type"] in ("gamepad", "gamepadRemoved")
    ]


async def deliver(page, name):
    await page.evaluate(f"name => {FIXTURE}.event(name)", name)
    await page.wait_for_function(f"name => {FIXTURE}.delivered(name)", arg=name)
    return await snapshot(page)


async def microphone(page):
    mic = page.get_by_role("button", name="Microphone", exact=True)
    state = await deliver(page, "micUnsupported")
    await expect(mic).to_have_count(0)
    assert state["desktop"]["mic"] == "unsupported"
    assert not commands(state, "mic") and not state["mediaCalls"]
    await deliver(page, "micReady")
    await mic.click()
    toggle = page.get_by_role("checkbox", name="Send this computer's microphone", exact=False)
    await toggle.click()
    await expect(page.get_by_text("Microphone access isn't allowed", exact=False)).to_be_visible()
    await expect(toggle).not_to_be_checked()
    state = await snapshot(page)
    assert [(r["sid"], r["enabled"]) for r in commands(state, "mic")] == [(1, True), (1, False)]
    assert len(state["mediaCalls"]) == 1
    assert isinstance(state["mediaCalls"][0].get("audio"), dict)
    assert not state["mediaCalls"][0].get("video")
    assert not state["desktop"]["micOn"]
    await mic.click()
    return "media.mic: unsupported report hid control; ready allowed enable; synthetic denial sent disable."


async def camera(page):
    button = page.get_by_role("button", name="USB video", exact=True)
    await expect(button).to_have_count(0)
    state = await snapshot(page)
    assert state["desktop"]["camera"] is None and not commands(state, "camera")
    await deliver(page, "cameraAvailable")
    await button.click()
    toggle = page.get_by_role("checkbox", name="Send this computer’s camera", exact=True)
    await toggle.check()
    state = await snapshot(page)
    requests = commands(state, "camera")
    assert len(requests) == 1 and requests[0]["sid"] == 1
    generation = requests[0]["generation"]
    assert generation > 0
    state = await deliver(page, "cameraStale")
    assert state["desktop"]["camera"] == "available" and len(state["mediaCalls"]) == 1
    state = await deliver(page, "cameraReady")
    assert state["desktop"]["camera"] == "ready" and len(state["mediaCalls"]) == 1
    await deliver(page, "cameraStreaming")
    await expect(page.get_by_text("Camera access denied.", exact=False)).to_be_visible()
    await expect(toggle).not_to_be_checked()
    state = await snapshot(page)
    assert [(r["sid"], r["generation"]) for r in commands(state, "camera")] == [(1, generation), (1, 0)]
    assert len(state["mediaCalls"]) == 2
    assert isinstance(state["mediaCalls"][1].get("video"), dict) and state["mediaCalls"][1]["audio"] is False
    assert not state["desktop"]["cameraOn"]
    await button.click()
    return "media.camera: absent report hid control; stale and ready responses left camera closed; streaming tried capture; denial sent disable."


async def gamepad(page):
    button = page.get_by_role(
        "button", name=re.compile(r"^Gamepads(?: \(plugged into the remote computer\))?$")
    )
    await deliver(page, "gamepadUnsupported")
    await expect(button).to_have_count(0)
    await page.evaluate(f"{FIXTURE}.pad(true)")
    await expect(button).to_be_visible()
    state = await snapshot(page)
    assert state["desktop"]["notice"] == "gamepadUnavailable"
    assert not state["desktop"]["gamepadSendable"] and not pad_events(state)

    await deliver(page, "gamepadReady")
    await expect(button).to_have_accessible_name("Gamepads (plugged into the remote computer)")
    await page.wait_for_function(
        f"""() => {FIXTURE}.peek().requests.some(r => r.cmd === "input" &&
        r.sid === 1 && r.events.some(event => event.type === "gamepad" && event.buttons === 4096))"""
    )
    before_disable = pad_events(await snapshot(page))
    await button.click()
    toggle = page.get_by_role("checkbox", name="Plug gamepads into the remote computer", exact=False)
    await toggle.uncheck()
    state = await snapshot(page)
    events = pad_events(state)
    assert any(event["type"] == "gamepad" and event["buttons"] == 4096 for event in events)
    removed = [e["pad"] for e in events[len(before_disable):] if e["type"] == "gamepadRemoved"]
    assert 0 in removed
    assert not state["desktop"]["gamepadSendable"]
    await page.evaluate(f"{FIXTURE}.pad(false)")
    await page.evaluate(f"{FIXTURE}.pad(true)")
    state = await snapshot(page)
    assert pad_events(state) == events
    await button.click()
    return "input.gamepad: synthetic pad exposed control; unsupported sent no pad input; ready sent A; disable removed pad and blocked further input."


async def route_observation(page):
    route = page.locator(".route-button")
    await expect(route).to_have_count(0)
    for event, name, direct, status in (
        ("routeUnavailable", "Relayed", False, "Direct negotiation is unavailable."),
        ("routeDirect", "Direct", True, "Video and audio are direct."),
        ("routeLost", "Relayed", False, "The direct connection dropped"),
    ):
        state = await deliver(page, event)
        assert state["desktop"]["direct"] is direct
        await expect(route).to_have_accessible_name(f"{name} · Connection details")
        if event == "routeUnavailable":
            await route.click()
        await expect(page.locator(".route-pop").get_by_role("status")).to_contain_text(status)
    await route.click()
    return "session.direct: connect requested preferDirect; synthetic unavailable, direct and lost reports updated route status."


async def remote_app(page):
    await page.get_by_role("radio", name="Relay only", exact=True).check()
    alongside = page.get_by_role("button", name="Open a remote app alongside this desktop")
    await alongside.click()
    await page.wait_for_function(f"""() => {FIXTURE}.peek().draftError === "applicationUnavailable" """)
    state = await snapshot(page)
    assert not commands(state, "application")
    await alongside.click()
    await page.wait_for_function(f"""() => {FIXTURE}.peek().requests
        .filter(r => r.cmd === "connect" && r.application === true).length === 2""")
    await page.evaluate(f"{FIXTURE}.showApp()")
    picker = page.locator(".app-picker")
    window = picker.get_by_role("button", name="Synthetic document", exact=False)
    await expect(window).to_be_enabled()
    await picker.get_by_role("checkbox", name="Open in a new window").uncheck()
    await window.click()
    await expect(picker.get_by_role("status")).to_contain_text("Couldn’t capture this window")
    await expect(window).to_be_disabled()
    await picker.get_by_role("button", name="Refresh").click()
    await expect(picker.get_by_role("status")).to_contain_text("The remote PC is locked")
    await expect(window).to_be_disabled()
    state = await snapshot(page)
    assert [(r["sid"], r["window"]) for r in commands(state, "application")] == [(2, 17), (2, None)]
    assert [(r.get("application", False), r["route"]) for r in commands(state, "connect")] == [
        (False, "preferDirect"), (True, "relayOnly"), (True, "relayOnly"),
    ]
    return "app.remote: application connect rejected once; retry sent window selection and refresh; failure and lock disabled selection."


async def exercise(page):
    await page.get_by_role("radio", name="Prefer direct", exact=True).check()
    await page.evaluate(f"{FIXTURE}.open()")
    await page.wait_for_function(f"""() => {FIXTURE}.peek().desktop.state === "live" """)
    await expect(page.get_by_role("heading", name="Synthetic host")).to_be_visible()
    observations = [
        await route_observation(page),
        await microphone(page),
        await camera(page),
        await gamepad(page),
        await remote_app(page),
    ]
    return observations + [
        "Boundary: real Web UI, session and worker emitted JSON to an in-memory socket; no binary payload observed.",
        "Unverified: physical capture and permissions, host drivers and window capture, input delivery, "
        "media encoding and delivery, direct negotiation and packets, deployed support.",
    ]
