"""Check synthetic peripheral consent in isolated Chromium without real devices."""
import asyncio, json, os, sys
from pathlib import Path
from tempfile import TemporaryDirectory
from playwright.async_api import async_playwright
CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://peripheral-consent.invalid"
BUNDLE = """
import { build } from "vite";
import react from "@vitejs/plugin-react";
const result = await build({ configFile: false, envFile: false, publicDir: false, logLevel: "silent",
  plugins: [react()], cacheDir: process.argv[1], build: { write: false, modulePreload: false, cssCodeSplit: false, assetsInlineLimit: () => true,
  rolldownOptions: { input: "tests/browser/peripheral-consent.js", output: { entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" } } } });
process.stdout.write(JSON.stringify(Object.fromEntries(result.output.map((item) =>
  ["/" + item.fileName, item.type === "chunk" ? item.code : String(item.source)]))));
"""
PAGE = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css"><main id="root"></main><script type="module" src="/fixture.js"></script>'
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; connect-src 'none'"
INSPECT = """() => {
  const panel = document.querySelector('[data-testid="peripheral-consent"]');
  if (!panel) return null;
  const box = (el) => { const r = el.getBoundingClientRect(); return { w: r.width, h: r.height, top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
  const devices = [...panel.querySelectorAll('[data-testid^="peripheral-device-"]')].map((el) => {
    const reason = el.querySelector('[data-testid^="peripheral-reason-"]'), held = el.querySelector('[data-testid^="peripheral-occupancy-"]');
    return { id: el.dataset.testid.slice("peripheral-device-".length), consent: el.dataset.consent || "", occupancy: el.dataset.occupancy || "",
      kind: el.querySelector(".peripheral-consent__kind")?.textContent || "", state: el.querySelector('[data-testid^="peripheral-state-"]')?.textContent || "",
      reason: reason?.textContent || "", code: reason?.dataset.reason || "", held: held?.textContent || "", gate: window.peripheralConsentFixture.mediaGate(el.dataset.testid.slice("peripheral-device-".length)),
      buttons: [...el.querySelectorAll("button")].map((b) => ({ id: b.dataset.testid || "", text: b.textContent.trim(),
        aria: b.getAttribute("aria-label") || "", disabled: b.disabled, ...box(b) })), ...box(el) };
  });
  const boxes = [panel, panel.parentElement, panel.closest(".settings-body"), panel.querySelector(".peripheral-consent__list"),
    ...panel.querySelectorAll(".peripheral-consent__device")].filter(Boolean).map((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
  return { width: innerWidth, title: panel.querySelector(".row-title")?.textContent || "", text: panel.textContent || "", devices, boxes,
    fields: document.querySelectorAll("input,textarea,select,[contenteditable]").length, forms: document.querySelectorAll("form").length,
    storage: [localStorage.length, sessionStorage.length],
    overflow: document.documentElement.scrollWidth > innerWidth || document.body.scrollWidth > innerWidth };
}"""
TEXT = {
    "en": {
        "title": "Peripheral device consent", "empty": "No synthetic devices are registered.", "held": "Device occupied",
        "kind": {"microphone": "Synthetic microphone", "camera": "Synthetic camera", "peripheral": "Synthetic peripheral"},
        "short": {"microphone": "microphone", "camera": "camera", "peripheral": "peripheral"},
        "state": {"pending": "Awaiting approval", "approved": "Approved", "rejected": "Rejected", "revoked": "Approval revoked"},
        "action": {"approve": "Approve", "reject": "Reject", "revoke": "Revoke", "release": "Release"},
        "reason": {"driver-missing": "Driver unavailable", "rejected": "Approval rejected", "policy-blocked": "Blocked by policy", "in-use": "In use by another session", "consent-required": "Approval required", "revoked": "Approval revoked"},
    },
    "ko": {
        "title": "주변 장치 사용 승인", "empty": "등록된 합성 장치가 없습니다.", "held": "기기 점유 중",
        "kind": {"microphone": "합성 마이크", "camera": "합성 카메라", "peripheral": "합성 주변 장치"},
        "short": {"microphone": "마이크", "camera": "카메라", "peripheral": "주변 장치"},
        "state": {"pending": "승인 대기", "approved": "승인됨", "rejected": "거절됨", "revoked": "승인 회수됨"},
        "action": {"approve": "승인", "reject": "거절", "revoke": "승인 회수", "release": "점유 해제"},
        "reason": {"driver-missing": "드라이버 없음", "rejected": "승인 거절됨", "policy-blocked": "정책으로 차단됨", "in-use": "다른 세션이 사용 중", "consent-required": "승인 필요", "revoked": "승인 회수됨"},
    },
}
PENDING = {"approve", "reject"}
SCENARIOS = {
    "empty": [],
    "pending": [("mic-1", "microphone", "pending", "free", "consent-required", PENDING)],
    "approved": [("mic-1", "microphone", "approved", "free", None, {"revoke"})],
    "rejected": [("mic-1", "microphone", "rejected", "free", "rejected", {"approve"})],
    "revoked": [("mic-1", "microphone", "revoked", "free", "revoked", {"approve"})],
    "driver-missing": [("mic-1", "microphone", "approved", "free", "driver-missing", {"revoke"})],
    "policy-blocked": [("mic-1", "microphone", "approved", "free", "policy-blocked", {"revoke"})],
    "in-use": [("mic-1", "microphone", "approved", "other", "in-use", {"revoke"})],
    "held": [("mic-1", "microphone", "approved", "self", None, {"revoke", "release"})],
    "all-kinds": [("mic-1", "microphone", "pending", "free", "consent-required", PENDING),
                  ("cam-1", "camera", "pending", "free", "consent-required", PENDING),
                  ("usb-1", "peripheral", "pending", "free", "consent-required", PENDING)],
}
def check_view(data, width, lang, scenario):
    t, expected = TEXT[lang], SCENARIOS[scenario]
    assert isinstance(data, dict), "Missing peripheral consent panel"
    assert data["width"] == width and not (data["overflow"] or data["fields"] or data["forms"]) and data["storage"] == [0, 0], "Unexpected layout, storage, or inputs"
    assert all(b["scroll"] <= b["client"] + 1 for b in data["boxes"]), "Unexpected horizontal overflow"
    assert data["title"] == t["title"], "Unexpected peripheral consent title"
    assert len(data["devices"]) == len(expected), "Unexpected peripheral device count"
    if not expected: assert t["empty"] in data["text"], "Missing empty peripheral copy"
    for d, (id_, kind, consent, occupancy, reason, actions) in zip(data["devices"], expected):
        assert d["id"] == id_ and d["kind"] == t["kind"][kind], "Unexpected device identity"
        assert d["consent"] == consent and d["state"] == t["state"][consent], "Unexpected consent state"
        assert d["occupancy"] == occupancy and d["w"] > 0 and d["h"] > 0 and 0 <= d["left"] and d["right"] <= width, "Unexpected occupancy or device layout"
        assert d["code"] == (reason or "") and d["reason"] == (t["reason"][reason] if reason else ""), "Unexpected blocking reason"
        assert d["held"] == (t["held"] if occupancy == "self" else ""), "Unexpected held label"
        gate = {"allowed": True} if occupancy == "self" and not reason else {"allowed": False, "reason": reason or "released"}
        assert d["gate"] == gate, "Unexpected synthetic media gate result"
        assert len(d["buttons"]) == len(actions), "Unexpected action count"
        seen = set()
        for b in d["buttons"]:
            action = b["id"].removeprefix("peripheral-").removesuffix("-" + id_)
            assert action in actions and b["text"] == t["action"][action], "Unexpected action button"
            accessible = f"{t['short'][kind]} {b['text']}" if lang == "ko" else f"{b['text']} {t['short'][kind]}"
            assert b["aria"] == accessible and not b["disabled"], "Unexpected button semantics"
            assert b["w"] > 0 and b["h"] > 0 and b["left"] >= 0 and b["right"] <= width and b["top"] >= 0, "Unexpected button layout"
            seen.add(action)
        assert seen == actions, "Missing action button"
async def bundle(directory, environment):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUNDLE, directory,
        cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
    )
    try:
        output, _ = await asyncio.wait_for(process.communicate(), 30)
        assert process.returncode == 0 and output, "Fixture bundle failed"
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    files = json.loads(output)
    assert set(files) == {"/fixture.js", "/fixture.css"}
    return files
async def prepare(page, lang, scenario):
    if await page.evaluate("(a) => window.peripheralConsentFixture.prepare(...a)", [lang, scenario]) is not True:
        raise RuntimeError("Peripheral fixture did not prepare")
async def expect_events(page, expected):
    if await page.evaluate("() => window.peripheralConsentFixture.events()") != expected:
        raise RuntimeError("Unexpected consent action events")
async def tab_to(page, testid):
    await page.keyboard.press("Tab")
    active = await page.evaluate("() => document.activeElement === document.body ? null : document.activeElement?.dataset?.testid || '(unidentified element)'")
    if active != testid: raise RuntimeError(f"Unexpected peripheral tab order: expected {testid}, got {active}")
async def verify_cases(page):
    for lang in ("ko", "en"):
        for width in (320, 390):
            await page.set_viewport_size({"width": width, "height": 800})
            for scenario in SCENARIOS:
                await prepare(page, lang, scenario)
                check_view(await page.evaluate(INSPECT), width, lang, scenario)
        await page.set_viewport_size({"width": 320, "height": 800})
        cases = [
            ("pending", ["peripheral-approve-mic-1"], "approved", [{"action": "approve", "id": "mic-1"}]),
            ("pending", ["peripheral-approve-mic-1", "peripheral-reject-mic-1"], "rejected", [{"action": "reject", "id": "mic-1"}]),
            ("approved", ["peripheral-revoke-mic-1"], "revoked", [{"action": "revoke", "id": "mic-1"}]),
            ("held", ["peripheral-revoke-mic-1", "peripheral-release-mic-1"], "approved", [{"action": "release", "id": "mic-1", "released": True}]),
            ("rejected", ["peripheral-approve-mic-1"], "approved", [{"action": "approve", "id": "mic-1"}]),
        ]
        for scenario, keys, result, events in cases:
            await prepare(page, lang, scenario)
            for key in keys: await tab_to(page, key)
            await page.keyboard.press("Enter")
            check_view(await page.evaluate(INSPECT), 320, lang, result)
            await expect_events(page, events)
        await prepare(page, lang, "empty")
        await page.keyboard.press("Tab")
        assert not await page.locator('[data-testid="peripheral-consent"]').evaluate("(panel) => panel.contains(document.activeElement)")
        await page.keyboard.press("Enter")
        await expect_events(page, [])
async def exercise(context, files):
    failures = []
    assets = {
        ORIGIN + "/": ("text/html", PAGE),
        ORIGIN + "/fixture.js": ("text/javascript", files["/fixture.js"]),
        ORIGIN + "/fixture.css": ("text/css", files["/fixture.css"]),
    }
    async def route_asset(route):
        entry = assets.get(route.request.url) if route.request.method == "GET" else None
        if entry is None:
            failures.append(route.request.url)
            await route.abort()
            return
        content_type, body = entry
        headers = {"Content-Security-Policy": CSP, "Permissions-Policy": "camera=(), microphone=(), usb=()"}
        await route.fulfill(content_type=content_type, body=body, headers=headers)
    async def reject_socket(socket):
        failures.append(socket.url)
        await socket.close()
    await context.route("**/*", route_asset)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.set_default_timeout(5_000)
    page.on("pageerror", lambda error: failures.append(str(error)))
    await page.goto(ORIGIN + "/")
    await page.wait_for_function("() => window.peripheralConsentFixture !== undefined")
    await verify_cases(page)
    assert page.url == ORIGIN + "/"
    assert not await context.cookies(), "unexpected cookies"
    assert not failures, failures
async def run():
    with TemporaryDirectory(prefix="rete-peripheral-consent-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        files = await bundle(directory, environment)
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                context = await browser.new_context(locale="en-US", service_workers="block", viewport={"width": 320, "height": 800})
                await asyncio.wait_for(exercise(context, files), 60)
            finally:
                await browser.close()
if __name__ == "__main__":
    try:
        asyncio.run(run())
    except Exception:
        print("FAIL: peripheral consent browser fixture", file=sys.stderr)
        raise
    print("PASS: peripheral consent layout, reasons, actions, and offline isolation")
