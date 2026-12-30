"""Exercise synthetic room timeline in an offline Chrome context at 320px."""
import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-timeline-fixture.invalid"
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'"
PAGE = """<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Room timeline fixture</title>
<link rel="stylesheet" href="/fixture.css">
<div id="root" class="rete-ms"></div><script type="module" src="/fixture.js"></script>"""
BUNDLE = """
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { build } from "vite";
import { openLocalRoom } from "./src/lib/room.ts";
import { signRoomApproval } from "../integration/management/registry/room-approval.mjs";
import { openSyntheticRoomControl } from "../integration/management/registry/room-control.mjs";
const keys = generateKeyPairSync("ed25519");
const gates = { includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true };
const local = openLocalRoom(true, gates);
const readers = [null, local.invite(1, "view-only"), local.invite(2, "view-only")];
let now = 10;
const control = openSyntheticRoomControl({
  hostOptIn: true, gates, hostApprovalKey: keys.publicKey, clock: () => now,
  trustedReader: viewer => readers[viewer],
});
const emptyHost = control.hostHistory();
const first = control.join(readers[1]);
const second = control.join(readers[2]);
const approve = member => control.approve(member, signRoomApproval(keys.privateKey, {
  ...control.propose(member), expiresAt: 20,
}));
const snapshots = [{ member: control.timeline(first), host: emptyHost }];
const capture = member => snapshots.push({ member: control.timeline(member), host: control.hostHistory() });
assert.equal(control.admitTestAction(first, 1), false);
assert.equal(approve(first), true);
assert.equal(control.admitTestAction(first, 2), true);
capture(first);
now++;
assert.equal(approve(second), true);
assert.equal(control.admitTestAction(first, 3), false);
capture(first);
readers[1] = local.invite(1, "view-only");
assert.equal(control.join(readers[1]), undefined);
const replacement = control.join(readers[1]);
assert.equal(replacement.generation, 3);
assert.equal(control.canControl(second), false);
assert.equal(approve(replacement), true);
assert.equal(approve(second), true);
assert.equal(control.canControl(second), true);
assert.equal(control.demoteAll(), true);
assert.equal(control.canControl(second), false);
assert.equal(control.remove(replacement, "departed"), true);
assert.equal(control.admitTestAction(first, 4), false);
capture(second);
for (let sequence = 1; sequence <= 64; sequence++) {
  assert.equal(control.admitTestAction(second, sequence), false);
}
control.updateGates({ ...gates, entitled: false });
assert.equal(control.admitTestAction(second, 65), false);
capture(second);
assert.equal(snapshots.at(-1).host.length, 64);
const result = await build({
  configFile: false, envFile: false, publicDir: false, cacheDir: process.argv[1],
  define: { __ROOM_TIMELINE_SNAPSHOTS__: JSON.stringify(snapshots) },
  logLevel: "error", css: { postcss: { plugins: [] } }, oxc: { jsx: { runtime: "automatic" } },
  build: { write: false, modulePreload: false, cssCodeSplit: false, assetsInlineLimit: 0,
    rolldownOptions: { input: "tests/browser/room-timeline.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" } },
  },
});
process.stdout.write(JSON.stringify(Object.fromEntries(result.output.map(item => [
  "/" + item.fileName, String(item.type === "chunk" ? item.code : item.source),
]))));
"""
COPY = {
    "en-US": dict(title="Room control timeline", empty="No control events", next="Next snapshot",
                  denied="Test action denied", approved="Host approved",
                  authorized="Test action authorized", gate="Room access denied",
                  first="Viewer 1 (join 1)", second="Viewer 2 (join 2)",
                  host="Host room audit", host_empty="No room events", joined="Viewer joined",
                  replaced="Viewer replaced", third="Viewer 1 (join 3)", demoted="Host demoted control",
                  invalidated="Membership invalidated", revoked="Control revoked", left="Viewer left", ended="Room ended"),
    "ko-KR": dict(title="방 제어 기록", empty="제어 기록 없음", next="다음 기록",
                  denied="테스트 동작 거부", approved="방장 승인",
                  authorized="테스트 동작 허용", gate="방 접근 차단",
                  first="시청자 1 (가입 1)", second="시청자 2 (가입 2)",
                  host="방장 감사 기록", host_empty="방 기록 없음", joined="시청자 입장",
                  replaced="시청자 교체", third="시청자 1 (가입 3)", demoted="방장 제어권 강등",
                  invalidated="참여 자격 상실", revoked="제어권 회수", left="시청자 퇴장", ended="방 종료"),
}

async def bundle(directory, environment):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUNDLE, directory,
        cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
    )
    try:
        output, _ = await asyncio.wait_for(process.communicate(), 30)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if process.returncode != 0 or not output:
        raise RuntimeError("Could not bundle the timeline fixture")
    files = json.loads(output)
    assert set(files) == {"/fixture.css", "/fixture.js"}
    return {
        ORIGIN + "/": ("text/html", PAGE),
        ORIGIN + "/fixture.css": ("text/css", files["/fixture.css"]),
        ORIGIN + "/fixture.js": ("text/javascript", files["/fixture.js"]),
    }

async def exercise(context, assets, labels):
    remaining = dict(assets)
    violations = []
    async def fulfill(route):
        asset = remaining.pop(route.request.url, None) if route.request.method == "GET" else None
        if asset is None:
            violations.append(route.request.url)
            await route.abort()
            return
        mime, body = asset
        await route.fulfill(body=body, headers={
            "Content-Type": mime + "; charset=utf-8", "Content-Security-Policy": CSP,
            "Cache-Control": "no-store",
        })
    async def reject_socket(socket):
        violations.append(socket.url)
        await socket.close()
    await context.route("**/*", fulfill)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.on("pageerror", lambda error: violations.append(str(error)))
    await page.add_init_script("""
      window.roomPolicyViolations = [];
      addEventListener("securitypolicyviolation", event => roomPolicyViolations.push(event.violatedDirective));
    """)
    await page.goto(ORIGIN + "/")
    region = page.get_by_role("region", name=labels["title"], exact=True)
    next_snapshot = page.get_by_role("button", name=labels["next"], exact=True)
    results = region.locator("li strong")
    host = page.get_by_role("region", name=labels["host"], exact=True)
    audit = host.locator("li strong")
    await expect(host.get_by_role("status")).to_have_text(labels["host_empty"])
    await expect(region.get_by_role("status")).to_have_text(labels["empty"])
    await next_snapshot.click()
    await expect(results).to_have_text([labels["denied"], labels["approved"], labels["authorized"]])
    await expect(region.get_by_text(labels["second"], exact=False)).to_have_count(0)
    await expect(audit).to_have_text([
        labels["joined"], labels["joined"], labels["denied"], labels["approved"], labels["authorized"],
    ])
    await next_snapshot.click()
    await expect(results).to_have_text([
        labels["denied"], labels["approved"], labels["authorized"], labels["approved"], labels["denied"],
    ])
    handoff = region.get_by_role("listitem").nth(3)
    await expect(handoff).to_contain_text(labels["first"])
    await expect(handoff).to_contain_text(labels["second"])
    await expect(handoff).to_have_attribute("value", "4")
    for panel in (region, host):
        assert await panel.evaluate("""element => innerWidth === 320 &&
          document.documentElement.scrollWidth <= innerWidth &&
          element.scrollWidth <= element.clientWidth &&
          !!getComputedStyle(element).getPropertyValue("--klic-component-block-color-text").trim()
        """), "Timeline fixture overflows or lacks KLIC tokens at 320px"
    await next_snapshot.click()
    await expect(results).to_have_text([
        labels["approved"], labels["invalidated"], labels["approved"], labels["revoked"],
    ])
    await expect(audit).to_have_text([
        labels["joined"], labels["joined"], labels["denied"], labels["approved"], labels["authorized"],
        labels["approved"], labels["denied"], labels["replaced"], labels["invalidated"],
        labels["joined"], labels["approved"], labels["approved"], labels["revoked"], labels["demoted"], labels["left"],
    ])
    rows = host.get_by_role("listitem")
    for index, actors in ((7, ("first",)), (8, ("second",)), (9, ("third",)), (11, ("third", "second")), (12, ("second",))):
        for actor in actors:
            await expect(rows.nth(index)).to_contain_text(labels[actor])
    await next_snapshot.click()
    await expect(audit).to_have_text([labels["denied"]] * 62 + [labels["gate"]] * 2)
    await expect(rows.first).to_have_attribute("value", "18")
    await expect(rows.last).to_have_attribute("value", "81")
    await expect(host.get_by_role("listitem").last).to_contain_text(labels["ended"])
    await expect(next_snapshot).to_be_disabled()
    assert await page.evaluate("roomPolicyViolations") == []
    assert not remaining and not violations, (remaining.keys(), violations)

async def run():
    with TemporaryDirectory(prefix="rete-room-timeline-") as directory:
        environment = {"HOME": directory, "TMPDIR": directory, "PATH": os.environ.get("PATH", os.defpath)}
        assets = await bundle(directory, environment)
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment, timeout=5_000,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            )
            try:
                for locale, labels in COPY.items():
                    context = await browser.new_context(
                        locale=locale, offline=True, service_workers="block", reduced_motion="reduce",
                        viewport={"width": 320, "height": 800},
                    )
                    context.set_default_timeout(5_000)
                    try:
                        await asyncio.wait_for(exercise(context, assets, labels), 30)
                    finally:
                        await context.close()
            finally:
                await browser.close()

if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: isolated Korean and English room timeline at 320px in Chrome")
