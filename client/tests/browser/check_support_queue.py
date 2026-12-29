"""Exercise the callback-driven support queue in isolated 320px Chrome."""

import asyncio
import os
from contextlib import suppress
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_trust_expiry import CLIENT, TIMEOUT_MS, VITE_SERVER

SERVER = (
    VITE_SERVER.replace("trust-expiry.js", "support-queue.js")
    .replace("Missing trust rollout fixture bundle", "Missing support queue fixture bundle")
    .replace('href="data:,"', 'href="/favicon.ico"')
    .replace(' style="overflow: auto"', "")
    .replace('"/fixture.css": "text/css"', '"/fixture.css": "text/css", "/favicon.ico": "image/x-icon"')
    .replace("  res.writeHead(200,", '  if (req.url === "/favicon.ico") return res.writeHead(204).end();\n  res.writeHead(200,')
    .replace("style-src 'self' 'unsafe-inline'; img-src data:; font-src data:", "style-src 'self'; img-src 'self'")
)


DATA = r"""
import { createSupportAssignment } from "../integration/management/registry/support-assignment.mjs";
import { admin, viewer, device, fixture } from "../integration/management/tests/relay-alerts-fixture.mjs";

function snapshots(id, active) {
  const cleanup = [];
  const target = { ...device(1), id, generation: 2 };
  const fleet = fixture({ mock: { timers: { enable() {} } }, after: close => cleanup.push(close) }, [target]);
  try {
    const host = { ...viewer, id: "host", subject: "host" };
    const user = { ...viewer, id: "user", subject: "user" };
    const binding = fleet.binding(target), expiresAt = Date.now() + 120000;
    const support = createSupportAssignment({
      db: fleet.db, registry: fleet.registry, organizationId: "org", synthetic: true,
      resolveTarget: () => ({ host, user, operations: ["inspect"], expiresAt }),
      verifyContext(actor) {
        const role = actor === admin ? "dispatcher" : actor === host ? "host" : actor === user ? "user" : "operator";
        return { actor, role, synthetic: true, organizationId: "org", revision: "current", binding, site: "a",
          scopeRevision: role === "host" || role === "user" ? undefined : fleet.registry.me(actor).scopeRevision };
      },
    });
    const command = (action, revision) => ({
      action, revision, authorityRevision: "current", site: "a", deviceId: id, generation: 2,
    });
    const opened = support.mutate(admin, command("open", null));
    const open = support.listReviewed(viewer, "a");
    if (!active) {
      const claimed = support.mutateReviewed(viewer, {
        ...command("claim", opened.revision), authorityRevision: open.reviewRevision,
      });
      return { open, claimed };
    }
    const claim = support.mutate(viewer, command("claim", opened.revision));
    const controller = support.mutate(viewer, command("controller-ack", claim.revision));
    const waiting = support.listReviewed(viewer, "a");
    support.mutate(host, command("host-ack", controller.revision));
    const action = { operation: "inspect", hostId: host.id, userId: user.id, parameters: {} };
    const request = () => support.requestConsent(viewer, claim.assignmentId, action).id;
    const used = request();
    support.decideConsent(user, claim.assignmentId, used, action, "approve");
    support.consumeConsent(viewer, claim.assignmentId, used, action);
    support.decideConsent(user, claim.assignmentId, request(), action, "deny");
    return { waiting, active: support.listReviewed(viewer, "a") };
  } finally { cleanup.reverse().forEach(close => close()); }
}
const reviews = { ...snapshots("prior-" + "a".repeat(56), false), ...snapshots("current-device", true) };
files.set("/fixture.js", "globalThis.queueFixtureData = " + JSON.stringify(reviews) + ";\n" + files.get("/fixture.js"));
"""
SERVER = SERVER.replace("const types =", DATA + "\nconst types =")


async def exercise(context, origin):
    failures = []
    allowed = {origin + path for path in ("/", "/fixture.js", "/fixture.css", "/favicon.ico")}

    async def restrict(route):
        if route.request.method == "GET" and route.request.url in allowed:
            await route.continue_()
        else:
            failures.append("Unexpected HTTP request")
            await route.abort()

    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()

    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))
    await page.add_init_script("""window.policyViolations = [];
        addEventListener("securitypolicyviolation", event => policyViolations.push(event.violatedDirective));""")
    await page.goto(origin)

    async def finish(index, snapshot):
        await page.wait_for_function("index => queueFixture.calls.length > index", arg=index)
        await page.evaluate("args => queueFixture.finish(...args)", [index, snapshot])

    async def check_width():
        assert await page.evaluate("innerWidth === 320 && document.documentElement.scrollWidth <= innerWidth")

    prior_device = "prior-" + "a" * 56
    await finish(0, "open")
    ko = page.get_by_role("region", name="지원 배정 대기열")
    await expect(ko.get_by_role("heading", name=prior_device, exact=False)).to_be_visible()
    await page.keyboard.press("Tab")
    await expect(ko.get_by_role("button", name="다시 조회")).to_be_focused()
    await page.keyboard.press("Tab")
    await page.keyboard.press("Enter")
    await expect(ko.get_by_role("listitem")).to_contain_text(["배정 요청"])
    await check_width()

    await ko.get_by_role("button", name="담당 맡기").click()
    await expect(ko.get_by_role("button", name="담당 맡기")).to_have_attribute("aria-pressed", "true")
    await ko.get_by_role("button", name="선택한 작업 적용").click()
    await page.wait_for_function("queueFixture.calls.length === 2")
    review = await page.evaluate("queueFixtureData.open")
    assert await page.evaluate("queueFixture.calls[1]") == {
        "kind": "mutate", "input": {
            "action": "claim", "site": "a", "deviceId": prior_device, "generation": 2,
            "revision": review["items"][0]["revision"], "authorityRevision": review["reviewRevision"],
        },
    }
    await page.evaluate("queueFixture.render('second', 'en')")
    en = page.get_by_role("region", name="Support queue")
    await expect(en).to_be_visible()
    await page.wait_for_function("queueFixture.aborted(1)")
    await finish(1, "claimed")
    await finish(2, "waiting")
    await expect(en.get_by_text("Waiting for host confirmation", exact=False)).to_be_visible()
    await expect(page.get_by_text(prior_device, exact=False)).to_have_count(0)
    await expect(en.get_by_text("Host acknowledged", exact=True)).to_have_count(0)
    await en.locator("summary").click()
    await expect(en.get_by_role("listitem")).to_contain_text([
        "Request opened", "Operator assigned", "Controller acknowledged",
    ])
    await check_width()

    await en.get_by_role("button", name="Refresh").click()
    await finish(3, "active")
    await expect(en.get_by_text("Host acknowledged · Assigned to you", exact=True)).to_be_visible()
    await en.locator("summary").click()
    await expect(en.get_by_role("listitem")).to_contain_text([
        "Request opened", "Operator assigned", "Controller acknowledged", "Host acknowledged",
        "User consent requested", "User consent approved", "User consent used",
        "User consent requested", "User consent declined",
    ])
    assert await en.get_by_role("listitem").count() == len(
        await page.evaluate("queueFixtureData.active.items[0].events")
    )
    await page.evaluate("queueFixture.render('second', 'ko')")
    await expect(ko.get_by_role("listitem")).to_contain_text([
        "배정 요청", "담당 배정", "제어기 확인", "호스트 확인",
        "사용자 동의 요청", "사용자 동의 승인", "사용자 동의 사용", "사용자 동의 요청", "사용자 동의 거절",
    ])
    await check_width()
    await page.evaluate("queueFixture.render('second', 'en')")
    await en.get_by_role("button", name="Refresh").click()
    await page.wait_for_function("queueFixture.calls.length === 5")
    await page.evaluate("queueFixture.deny(4)")
    await expect(en.get_by_role("alert")).to_have_text("Could not verify support history. Refresh to try again.")
    await expect(en.get_by_text("current-device", exact=False)).to_have_count(0)
    await expect(en.get_by_text("private account diagnostic")).to_have_count(0)
    await en.get_by_role("button", name="Refresh").click()
    await page.wait_for_function("queueFixture.calls.length === 6")
    await page.evaluate("queueFixture.render(null, 'en')")
    await expect(en).to_have_count(0)
    await page.wait_for_function("queueFixture.aborted(5)")
    await finish(5, "active")
    await expect(page.get_by_text("current-device", exact=False)).to_have_count(0)
    assert await page.evaluate("policyViolations") == []
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-support-queue-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", SERVER, directory,
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
        )
        try:
            port = int(await asyncio.wait_for(process.stdout.readline(), timeout=30))
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                    args=["--disable-background-networking", "--disable-component-update",
                          "--disable-sync", "--no-proxy-server",
                          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
                )
                try:
                    context = await browser.new_context(
                        service_workers="block", reduced_motion="reduce", viewport={"width": 320, "height": 800},
                    )
                    try:
                        await asyncio.wait_for(exercise(context, f"http://127.0.0.1:{port}"), 30)
                    finally:
                        await context.close()
                finally:
                    await browser.close()
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
            await process.wait()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: scoped support queue in Korean and English at 320px")
