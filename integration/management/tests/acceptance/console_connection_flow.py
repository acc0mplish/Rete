#!/usr/bin/env python3
"""Disposable local console connection approval and handoff workflow regression."""
import argparse, json, math, re, time, traceback
from pathlib import Path
from urllib.parse import urlparse
from check import require, sign_in, spki_pin, wait_for_console
from console_device import bootstrap, console_action, device_post, CONSOLE

ORIGIN = "https://console.localhost:30443"
ISSUER = "https://localhost:30449"
CALLBACK = ORIGIN + "/auth/callback"
OWNER, OTHER = "m1", "m3"
LOCALE_COPY = {
    "en": {
        "required": "Fresh admin verification required.",
        "expired": "Verification expired. Fresh sign-in required.",
        "fresh": re.compile(r"^Verified · (?:\d+:\d{2}|\d+s) left$"),
        "sign_in_again": "Sign in again",
    },
    "ko": {
        "required": "새 관리자 인증이 필요합니다.",
        "expired": "인증이 만료되었습니다. 새 인증이 필요합니다.",
        "fresh": re.compile(r"^인증 확인됨 · 만료까지 (?:\d+:\d{2}|\d+s) 남음$"),
        "sign_in_again": "다시 로그인",
    },
}


def check(browser, config_path, config, expect):
    contexts = []
    external = []

    def guarded(context):
        contexts.append(context)
        def on_route(route):
            url = route.request.url
            if url.startswith(ORIGIN + "/") or url.startswith(ISSUER + "/") or url in (ORIGIN, ISSUER):
                route.continue_()
            elif url.startswith("data:") or url.startswith("blob:"):
                route.continue_()
            else:
                external.append(True)
                route.abort()
        context.route("**/*", on_route)
        return context

    try:
        p = guarded(browser.new_context()).new_page()
        v = guarded(browser.new_context()).new_page()
        reader = guarded(browser.new_context()).new_page()
        sign_in(p, ORIGIN, "u1")
        user, state = bootstrap(p)
        require(user["principal"]["id"] == OWNER and user["principal"]["role"] == "admin",
                "u1 must be local admin m1")
        p.evaluate("""() => {
            const localOrigins = new Set([
                "https://console.localhost:30443",
                "https://localhost:30449",
            ]);
            window.__reteOpenCalls = 0;
            window.__reteExternalOpens = 0;
            window.__reteOrigOpen = window.open;
            window.open = function (url) {
                window.__reteOpenCalls += 1;
                const target = String(url ?? "");
                let local = target === "about:blank";
                if (!local) {
                    try {
                        const resolved = new URL(target, window.location.href);
                        local = resolved.protocol === "https:" && localOrigins.has(resolved.origin);
                    } catch {}
                }
                if (!local) {
                    window.__reteExternalOpens += 1;
                    return null;
                }
                return window.__reteOrigOpen.apply(this, arguments);
            };
        }""")
        sign_in(v, ORIGIN, "u3")
        approver, _ = bootstrap(v)
        require(approver["principal"]["id"] == OTHER and approver["principal"]["role"] == "admin",
                "u3 must be local admin m3")
        sign_in(reader, ORIGIN, "u2")
        viewer, viewer_state = bootstrap(reader)
        require(viewer["principal"]["role"] == "viewer", "u2 must be viewer")

        def api(action, payload={}, code=200):
            return console_action(p, state, action, payload, code)

        def device(path, payload, exp=200):
            status, body = device_post(config_path, config, path, payload)
            require(status == exp, f"device {path.rsplit('/', 1)[-1]} HTTP {status} (expected {exp})")
            return body

        data = {"id": "pc1", "generation": 1}

        def observe(seq, version):
            info = {**data, "sequence": seq}
            device("/api/management/reports", {**info, "os": "macos", "version": "0.5.7"})
            device(CONSOLE + "/telemetry", {
                **info, "observedAt": int(time.time() * 1000), "disk": None, "route": "direct",
                "rttMs": 12, "pairing": "paired", "auth": "verified", "error": None,
                "appliedVersion": version,
            })

        def poll(act, request=None, code=200):
            payload = {**data, "action": act, "sequence": 2}
            if request is not None:
                payload["requestId"] = request
            return device(CONSOLE + "/consent", payload, code)

        observe(1, None)
        permissions = {
            "desktop": True, "virtualDisplay": False, "window": False, "terminal": True,
            "fileTransfer": False, "privacy": False, "requireOtp": False,
        }
        out = api("telemetry.permissions", {**data, "version": 0, "permissions": permissions})
        require(out["version"] == 1, "telemetry permissions version mismatch")
        require(not api("connection.list")["items"], "fresh tenant must have no connections")
        observe(2, 1)
        current = api("connection.list")
        require(len(current["items"]) == 1 and current["items"][0]["id"] == "pc1",
                "connection list does not expose the signed test device")
        require(not api("approval.list")["items"], "fresh tenant must have no approvals")

        p.set_default_timeout(6800)
        p.goto(ORIGIN + "/#/console/terminal")
        t = p.get_by_test_id
        expect(t("terminal-workspace")).to_be_visible()
        expect(t("terminal-host-pc1")).to_be_visible()
        require(t("terminal-host-pc2").count() == 0, "unexpected second terminal host")
        for op in ("quick", "broadcast", "input"):
            expect(t("terminal-command-" + op)).to_be_disabled()
        t("terminal-search").fill("NotMatched")
        expect(t("terminal-host-pc1")).to_have_count(0)
        t("terminal-search").fill("Office-One")
        t("terminal-star-pc1").click()
        expect(t("terminal-star-pc1").first).to_have_attribute("aria-pressed", "true")
        empty_counts = []
        for n in (2, 4, 1, 4):
            t("terminal-layout-" + str(n)).click()
            expect(p.locator(".rc-term__pane")).to_have_count(n)
            empty_panes = p.locator('.rc-term__pane[data-empty="true"]')
            expect(empty_panes).to_have_count(n)
            empty_counts.append(empty_panes.count())
        require(empty_counts == [2, 4, 1, 4],
                "pre-assignment layout did not record all panes empty")
        pane3 = t("terminal-pane-3")
        expect(pane3).to_be_visible()
        pane3.click()
        expect(pane3).to_have_attribute("data-active", "true")
        t("terminal-host-pc1").first.click()
        expect(pane3).to_have_attribute("data-empty", "false")
        expect(p.locator('.rc-term__pane[data-empty="true"]')).to_have_count(3)
        expect(p.locator('.rc-term__pane[data-empty="false"]')).to_have_count(1)
        panel = pane3.get_by_test_id("connection-panel")
        expect(panel).to_be_visible()
        panel.locator("li button").first.click()
        expect(t("connection-confirm-request")).to_be_enabled()
        require(p.evaluate("() => window.__reteOpenCalls") == 0,
                "controller attempted a window open before approval")
        require(not external, "controller attempted an external request before approval")

        p.evaluate("""() => {
            window.__lostTrials = 0;
            window.__reteConnectionSuccesses = 0;
            window.__reteConnectionAttemptSame = false;
            let firstAttempt = null;
            const orig = window.fetch.bind(window);
            const attemptOf = (body) => {
                try {
                    const stack = [JSON.parse(body)];
                    while (stack.length) {
                        const value = stack.pop();
                        if (!value || typeof value !== "object") continue;
                        if (typeof value.attemptId === "string") return value.attemptId;
                        for (const child of Object.values(value)) {
                            if (child && typeof child === "object") stack.push(child);
                        }
                    }
                } catch {}
                return null;
            };
            window.fetch = async (input, init) => {
                const body = typeof init?.body === "string" ? init.body : "";
                const matching = body.includes("connection.request");
                const attempt = matching ? attemptOf(body) : null;
                const response = await orig(input, init);
                if (matching && response.ok) {
                    window.__reteConnectionSuccesses += 1;
                    if (window.__lostTrials === 0) {
                        firstAttempt = attempt;
                        await response.text();
                        window.__lostTrials += 1;
                        throw new TypeError("test response lost");
                    }
                    window.__reteConnectionAttemptSame = firstAttempt !== null
                        && attempt !== null && firstAttempt === attempt;
                }
                return response;
            };
        }""")
        t("connection-confirm-request").click()
        p.wait_for_function("() => window.__lostTrials === 1", timeout=5000)
        expect(t("connection-error")).to_be_visible()
        expect(t("connection-request")).to_have_count(0)
        confirm_button = t("connection-confirm-request")
        expect(confirm_button).to_be_visible()
        expect(confirm_button).to_be_enabled()
        own = api("approval.list")
        require(len(own["items"]) == 1 and own["items"][0]["own"] is True,
                "lost response must keep exactly one own approval request")
        owner = own["items"][0]
        q = {"requestId": owner["requestId"]}
        require(api("connection.status", q)["state"] == "pending", "connection request is not pending")
        require(api("shell.read")["badges"].get("approval") == 0, "approval badge changed")
        retry_button = t("connection-retry")
        if retry_button.count():
            expect(retry_button).to_be_visible()
            expect(retry_button).to_be_enabled()
            retry_button.click()
        else:
            confirm_button.click()
        p.wait_for_function(
            "() => window.__lostTrials === 1 && window.__reteConnectionSuccesses >= 2",
            timeout=5000)
        require(p.evaluate("() => window.__reteConnectionAttemptSame") is True,
                "retried connection request must repeat the same attempt id")
        require(p.evaluate("() => window.__reteConnectionSuccesses") == 2,
                "retry must issue exactly one follow-up connection request")
        expect(t("connection-request")).to_be_visible()
        own = api("approval.list")
        require(len(own["items"]) == 1 and own["items"][0]["own"] is True
                and own["items"][0]["requestId"] == q["requestId"],
                "retry must keep the same single own approval request")
        require(api("connection.status", q)["state"] == "pending",
                "connection request is not pending after retry")
        require(api("shell.read")["badges"].get("approval") == 0, "approval badge changed")

        layout_events = []
        def record_layout_request(request):
            if request.method != "POST" or not request.url.endswith("/api/management/console"):
                return
            try:
                payload = request.post_data_json
            except Exception:
                return
            if not isinstance(payload, dict):
                return
            action = payload.get("action")
            if action in ("connection.request", "connection.cancel",
                          "connection.release", "connection.open"):
                layout_events.append(action)

        p.on("request", record_layout_request)
        try:
            t("terminal-layout-1").click()
            expect(p.locator(".rc-term__pane:visible")).to_have_count(1)
            expect(p.locator('.rc-term__pane[data-empty="false"]:visible')).to_have_count(0)
            expect(p.locator('.rc-term__pane[data-empty="true"]:visible')).to_have_count(1)
            expect(pane3).to_be_hidden()
            p.wait_for_timeout(450)
            require("connection.cancel" not in layout_events and "connection.release" not in layout_events,
                    "layout shrink attempted connection.cancel or connection.release")
            require(not layout_events,
                    "layout shrink attempted an additional connection control request")
            own = api("approval.list")
            require(len(own["items"]) == 1 and own["items"][0]["own"] is True
                    and own["items"][0]["requestId"] == q["requestId"],
                    "layout shrink lost or replaced the single own approval request")
            require(api("connection.status", q)["state"] == "pending",
                    "layout shrink did not keep the connection pending")
            t("terminal-layout-4").click()
            expect(p.locator(".rc-term__pane")).to_have_count(4)
            expect(p.locator('.rc-term__pane[data-empty="true"]')).to_have_count(3)
            expect(p.locator('.rc-term__pane[data-empty="false"]')).to_have_count(1)
            pane3 = t("terminal-pane-3")
            expect(pane3).to_have_attribute("data-empty", "false")
            expect(pane3.get_by_test_id("connection-request")).to_be_visible()
            expect(t("connection-request")).to_have_count(1)
            p.wait_for_timeout(450)
            require("connection.cancel" not in layout_events and "connection.release" not in layout_events,
                    "layout restore attempted connection.cancel or connection.release")
            require(not layout_events,
                    "layout restore attempted an additional connection control request")
            own = api("approval.list")
            require(len(own["items"]) == 1 and own["items"][0]["own"] is True
                    and own["items"][0]["requestId"] == q["requestId"],
                    "layout restore changed the single own approval request")
            require(api("connection.status", q)["state"] == "pending",
                    "layout restore did not keep the connection pending")
            require(api("shell.read")["badges"].get("approval") == 0,
                    "approval badge changed after layout restore")
        finally:
            p.remove_listener("request", record_layout_request)

        console_action(reader, viewer_state, "approval.list", {}, 403)
        _, approver_state = bootstrap(v)
        def other(method, payload={}, expected=200):
            return console_action(v, approver_state, method, payload, expected)
        own = api("approval.list")
        require(not own["verified"], "u1 approval list unexpectedly MFA verified")
        require(len(own["items"]) == 1 and own["items"][0]["own"] is True,
                "owner approval list lost the single request")
        que = other("approval.list")
        require(not que["verified"], "u3 approval list unexpectedly MFA verified")
        require(len(que["items"]) == 1, "approver does not see exactly one request")
        request = que["items"][0]
        require(request["target"] == "Office-One" and request["requester"] == "admin"
                and not request["own"], "approval request does not match the owner selection")
        dec = {**q, "allow": True}
        other("approval.decide", dec, 403)
        v.goto(ORIGIN + "/auth/fresh")
        with v.expect_response(lambda response: response.url.startswith(ORIGIN + "/auth/callback?")) as result:
            v.locator('button[data-subject="u3"]').click()
        require(result.value.status in (302, 303), "fresh approver callback was not a redirect")
        wait_for_console(v, ORIGIN)
        fresh_approver, approver_state = bootstrap(v)
        fresh_principal = fresh_approver.get("principal") if isinstance(fresh_approver, dict) else None
        require(
            isinstance(fresh_principal, dict)
            and fresh_principal.get("id") == OTHER
            and fresh_principal.get("id") == approver["principal"]["id"]
            and fresh_principal.get("id") != user["principal"]["id"]
            and fresh_principal.get("role") == "admin"
            and fresh_principal.get("role") == approver["principal"]["role"],
            "fresh approver must be an independent local admin m3",
        )
        que = other("approval.list")
        require(que.get("verified") is True, "approver MFA verification missing")
        require(0 < que["expiresAt"] - que["now"] <= 300000,
                "approver MFA verification outside lifetime")
        decided = other("approval.decide", dec)
        require(not decided["items"], "approved request still pending")
        require(decided["history"][0]["approval"] == "approved", "approval history mismatch")
        other("approval.decide", dec, 409)
        api("connection.open", q, 409)
        poll("allow", q["requestId"])
        approved = api("connection.status", q)
        require(approved["state"] == "approved" and approved["consent"] == "allowed",
                "signed device consent did not approve the connection")
        expect(t("connection-open")).to_be_enabled(timeout=17000)

        page_count = len(p.context.pages)
        p.evaluate("() => { window.__savedOpen = window.open; window.open = () => null; }")
        t("connection-open").click()
        expect(t("connection-popup-blocked")).to_be_visible()
        row = api("connection.status", q)
        require(row["state"] == "approved" and row["opened"] is False,
                "blocked popup consumed the connection handoff")
        require(len(p.context.pages) == page_count, "blocked popup created a page")
        expect(t("connection-handoff-consumed")).to_have_count(0)
        p.evaluate("() => { window.open = window.__savedOpen; }")

        p.evaluate("""() => {
            const orig = window.fetch.bind(window);
            window.lostTrials = 0;
            window.fetch = async (input, init) => {
                const response = await orig(input, init);
                if (typeof init?.body === "string" && init.body.includes("connection.open")
                    && response.ok) {
                    await response.text();
                    window.lostTrials += 1;
                    throw new TypeError("test response lost");
                }
                return response;
            };
        }""")
        page_count = len(p.context.pages)
        open_button = t("connection-open")
        if open_button.count() and open_button.is_visible():
            expect(open_button).to_be_enabled(timeout=5000)
            open_button.click()
        else:
            popup_retry = t("connection-popup-retry")
            expect(popup_retry).to_be_visible()
            expect(popup_retry).to_be_enabled()
            popup_retry.click()
        p.wait_for_function("() => window.lostTrials === 1", timeout=5000)
        p.wait_for_timeout(450)
        require(len(p.context.pages) == page_count, "lost receipt opened a browser window")
        row = api("connection.status", q)
        require(row["state"] == "approved" and row["opened"] is True,
                "accepted open response was not recorded by the server")
        require(t("connection-open").count() == 0 or t("connection-open").is_disabled(),
                "open stayed enabled after an accepted open")
        t("connection-refresh").click()
        p.wait_for_timeout(550)
        danger = t("connection-open").count() and t("connection-open").is_enabled()
        if danger:
            api("connection.release", q)
        require(not danger, "availability refresh re-enabled an unresolved handoff")
        if t("connection-reconcile").count():
            expect(t("connection-reconcile")).to_be_enabled()
            t("connection-reconcile").click()
        elif t("connection-retry").count():
            t("connection-retry").click()
        expect(t("connection-handoff-consumed")).to_be_visible(timeout=9000)
        expect(t("connection-open")).to_have_count(0)
        expect(t("connection-release")).to_be_enabled()
        require(t("connection-handoff-opened").count() == 0, "handoff reported a popup open")
        t("connection-release").click()
        expect(t("connection-release")).to_have_count(0)
        require(api("connection.status", q)["state"] == "released",
                "connection was not released after reconciliation")
        expect(t("connection-handoff-consumed")).to_have_count(0)

        # #201: fresh request committed while its success response is held.
        # Approval history still holds the earlier approved decision; only pending items must empty.
        require(not api("approval.list")["items"], "approval queue not empty after release")
        listed = api("connection.list")["items"]
        require(len(listed) == 1 and listed[0]["id"] == "pc1",
                "released device is not the single eligible test device")
        p.goto(ORIGIN + "/#/console/settings")
        expect(t("console-settings")).to_be_visible()
        expect(t("terminal-workspace")).to_have_count(0)
        p.goto(ORIGIN + "/#/console/terminal")
        expect(t("terminal-host-pc1").first).to_be_visible()
        t("terminal-host-pc1").first.click()
        expect(t("connection-panel")).to_be_visible()
        t("connection-panel").locator("li button").first.click()
        expect(t("connection-confirm-request")).to_be_enabled()

        events = []
        cancel_ids = []
        def record_response(response):
            if not response.url.endswith("/api/management/console"):
                return
            try:
                payload = response.request.post_data_json
            except Exception:
                return
            if not isinstance(payload, dict):
                return
            action = payload.get("action")
            if action in ("connection.request", "connection.cancel",
                          "connection.release", "connection.open"):
                events.append((action, response.status))
                if action == "connection.cancel":
                    body = payload.get("payload")
                    cancel_ids.append(body.get("requestId") if isinstance(body, dict) else None)

        p.on("response", record_response)
        try:
            p.evaluate("""() => {
                const raw = window.fetch.bind(window);
                window.__rete201OrigFetch = window.fetch;
                window.__rete201Waiting = false;
                window.__rete201Held = 0;
                window.__rete201Resume = null;
                window.fetch = async (input, init) => {
                    const response = await raw(input, init);
                    const body = typeof init?.body === "string" ? init.body : "";
                    if (body.includes("connection.request") && response.ok) {
                        window.__rete201Held += 1;
                        await new Promise((resolve) => {
                            window.__rete201Resume = resolve;
                            window.__rete201Waiting = true;
                        });
                    }
                    return response;
                };
            }""")
            page_count = len(p.context.pages)
            t("connection-confirm-request").click()
            p.wait_for_function("() => window.__rete201Waiting === true", timeout=5000)
            held = api("approval.list")["items"]
            require(len(held) == 1 and held[0]["own"] is True,
                    "fresh request must await one own approval")
            q2 = {"requestId": held[0].get("requestId")}
            require(isinstance(q2["requestId"], str) and q2["requestId"],
                    "second approval request id is missing")
            require(api("connection.status", q2)["state"] == "pending",
                    "fresh request is not pending before navigation")
            p.goto(ORIGIN + "/#/console/settings")
            expect(t("console-settings")).to_be_visible()
            expect(t("terminal-workspace")).to_have_count(0)
            p.evaluate("""() => {
                if (typeof window.__rete201OrigFetch === "function") {
                    window.fetch = window.__rete201OrigFetch;
                }
                delete window.__rete201OrigFetch;
                const resume = window.__rete201Resume;
                window.__rete201Resume = null;
                if (typeof resume === "function") resume();
            }""")
            deadline = time.monotonic() + 3.0
            while len(events) < 2 and time.monotonic() < deadline:
                p.wait_for_timeout(120)
            final = api("connection.status", q2)
            require(p.evaluate("() => window.__rete201Held") == 1,
                    "expected exactly one held fresh connection request")
            require(events == [("connection.request", 200), ("connection.cancel", 200)],
                    "early close must issue one request and one cancel only")
            require(
                len(cancel_ids) == 1
                and isinstance(cancel_ids[0], str)
                and cancel_ids[0] is not None
                and cancel_ids[0] == q2["requestId"],
                "cancel did not target the second request",
            )
            require(not api("approval.list")["items"], "cancelled request is still pending")
            require(final["state"] == "cancelled",
                    "connection was not cancelled after navigation")
            require(len(p.context.pages) == page_count, "early close opened a browser page")
        finally:
            p.remove_listener("response", record_response)

        require(p.evaluate("() => window.lostTrials") == 1, "expected exactly one accepted open")
        require(p.evaluate("() => window.__reteExternalOpens || 0") == 0,
                "controller opened a window outside the local origins")
        require(not external, "console attempted a request outside the local origins")

        # #202: fresh MFA auth returns only to the fixed approval route and refetches its data.
        approval_url = ORIGIN + "/#/console/approval"
        fresh_page = guarded(browser.new_context()).new_page()
        sign_in(fresh_page, ORIGIN, "u1")
        expect(fresh_page.locator(".rete-portal")).to_be_visible()
        fresh_user, _ = bootstrap(fresh_page)
        require(fresh_user["principal"]["id"] == OWNER, "fresh u1 session is not local admin m1")

        approval_responses = []
        def record_approval_response(response):
            try:
                if not response.url.endswith("/api/management/console"):
                    return
                payload = response.request.post_data_json
            except Exception:
                return
            if isinstance(payload, dict) and payload.get("action") == "approval.list":
                approval_responses.append(response)

        def wait_approval_response(label):
            deadline = time.monotonic() + 8.0
            while not approval_responses and time.monotonic() < deadline:
                fresh_page.wait_for_timeout(100)
            require(approval_responses, f"{label} did not issue approval.list")
            response = approval_responses[-1]
            require(response.status == 200, f"{label} HTTP {response.status} (expected 200)")
            try:
                body = response.json()
            except Exception as exc:
                raise RuntimeError(f"{label} response is unreadable") from exc
            require(
                isinstance(body, dict)
                and set(body) == {"scopeRevision", "data"}
                and isinstance(body.get("scopeRevision"), str)
                and isinstance(body.get("data"), dict)
                and isinstance(body["data"].get("items"), list),
                f"{label} returned unexpected data",
            )
            return body["data"]

        fresh_page.on("response", record_approval_response)
        try:
            fresh_page.goto(approval_url)
            approval_root = fresh_page.locator(".rp-approval")
            expect(approval_root).to_be_visible(timeout=15000)
            initial_data = wait_approval_response("initial approval.list")
            require(initial_data.get("verified") is False,
                    "approval page was unexpectedly verified before fresh sign-in")
            initial_now = initial_data.get("now")
            require(
                isinstance(initial_now, (int, float))
                and not isinstance(initial_now, bool)
                and math.isfinite(initial_now),
                "initial approval.list now is not finite",
            )
            initial_expires = initial_data.get("expiresAt")
            initial_expired = (
                isinstance(initial_expires, (int, float))
                and not isinstance(initial_expires, bool)
                and math.isfinite(initial_expires)
                and initial_expires <= initial_now
            )
            initial_lang = fresh_page.locator("html").get_attribute("lang")
            require(initial_lang in LOCALE_COPY, "initial approval page html lang is not ko or en")
            initial_copy = LOCALE_COPY[initial_lang]
            status = approval_root.locator(".rp-approval__status")
            expect(status).to_be_visible()
            expect(status).to_have_attribute("data-state", "expired" if initial_expired else "required")
            expect(status).to_have_text(
                initial_copy["expired"] if initial_expired else initial_copy["required"]
            )
            sign_in_again = fresh_page.locator(".rp-approval button.rp-approval__button--primary").first
            expect(sign_in_again).to_be_visible()
            expect(sign_in_again).to_be_enabled()
            expect(sign_in_again).to_have_text(initial_copy["sign_in_again"])
            approval_responses.clear()
            with fresh_page.expect_request(
                lambda request: urlparse(request.url).path == "/auth/fresh"
            ) as fresh_login:
                sign_in_again.click()
            fresh_request = fresh_login.value
            target = urlparse(fresh_request.url)
            origin = urlparse(ORIGIN)
            require(fresh_request.method == "GET",
                    "Sign in again did not issue an outgoing GET")
            require(
                target.scheme == origin.scheme
                and target.netloc == origin.netloc
                and target.path == "/auth/fresh"
                and target.query == "returnTo=approval"
                and target.fragment == "",
                "Sign in again did not request the exact fixed approval fresh login",
            )
            choice = fresh_page.locator('button[data-subject="u1"]')
            expect(choice).to_be_visible(timeout=15000)
            require(fresh_page.url.startswith(ISSUER + "/authorize?"),
                    "fresh auth did not use the fixed local provider")
            approval_responses.clear()
            with fresh_page.expect_response(
                lambda response: response.url.startswith(CALLBACK + "?")
            ) as callback:
                choice.click()
            require(callback.value.status in (302, 303),
                    "fresh approval callback was not a redirect")
            fresh_page.wait_for_url(lambda url: url == approval_url, timeout=15000)
            require(fresh_page.url == approval_url,
                    "fresh approval login did not land on the fixed approval route")
            expect(approval_root).to_be_visible(timeout=15000)
            refreshed_data = wait_approval_response("post-return approval.list")
            require(refreshed_data.get("verified") is True,
                    "post-return approval.list is not verified")
            now = refreshed_data.get("now")
            expires_at = refreshed_data.get("expiresAt")
            require(
                isinstance(now, (int, float))
                and not isinstance(now, bool)
                and math.isfinite(now),
                "post-return approval.list now is not finite",
            )
            require(
                isinstance(expires_at, (int, float))
                and not isinstance(expires_at, bool)
                and math.isfinite(expires_at),
                "post-return approval.list expiresAt is not finite",
            )
            require(expires_at > now,
                    "post-return approval.list verification is already expired")
            returned_lang = fresh_page.locator("html").get_attribute("lang")
            require(returned_lang in LOCALE_COPY, "post-return approval page html lang is not ko or en")
            returned_copy = LOCALE_COPY[returned_lang]
            status = approval_root.locator(".rp-approval__status")
            expect(status).to_have_attribute("data-state", "fresh", timeout=15000)
            expect(status).to_have_text(
                returned_copy["fresh"],
                timeout=15000,
            )
        finally:
            fresh_page.remove_listener("response", record_approval_response)

        bad_url = ORIGIN + "/auth/fresh?returnTo=https://example.invalid"
        variation_requests = []
        def record_variation_request(request):
            variation_requests.append(request.url)

        fresh_page.on("request", record_variation_request)
        try:
            rejected = fresh_page.goto(bad_url)
        finally:
            fresh_page.remove_listener("request", record_variation_request)
        require(rejected is not None, "unsupported returnTo navigation returned no response")
        require(rejected.status == 400,
                f"unsupported returnTo HTTP {rejected.status} (expected 400)")
        require(rejected.request.redirected_from is None,
                "unsupported returnTo response was redirected")
        require(fresh_page.url == bad_url,
                "unsupported returnTo navigation left the fixed URL")
        require(
            all(url == ORIGIN or url.startswith(ORIGIN + "/") for url in variation_requests),
            "unsupported returnTo issued a cross-origin request",
        )
        require(not external, "console fresh approval flow attempted a request outside local origins")
    finally:
        for context in contexts:
            context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--chrome", action="store_true")
    parser.add_argument("--disposable-fixture", action="store_true")
    args = parser.parse_args()
    try:
        require(args.disposable_fixture, "--disposable-fixture is required")
        from playwright.sync_api import expect, sync_playwright
        config_path = args.config.resolve(strict=True)
        config = json.loads(config_path.read_text(encoding="utf-8"))
        require(config.get("origin") == ORIGIN, "config origin is not the disposable console origin")
        oidc = config.get("oidc")
        require(
            isinstance(oidc, dict) and oidc.get("issuer") == ISSUER,
            "config OIDC issuer is not the disposable local issuer",
        )
        provider = json.loads(config_path.with_name("provider.json").read_text(encoding="utf-8"))
        require(isinstance(provider, dict), "provider config is not an object")
        require(provider.get("issuer") == ISSUER, "provider issuer is not the disposable local issuer")
        require(
            provider.get("redirectUri") == CALLBACK,
            "provider redirect URI is not the disposable console callback",
        )
        require(
            provider.get("testConsoleFixture") is True,
            "provider is not the console disposable fixture",
        )
        pins = ",".join(spki_pin(cert) for cert in (config["tls"]["cert"], provider["cert"]))
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                channel="chrome" if args.chrome else "chromium", headless=True,
                args=[f"--ignore-certificate-errors-spki-list={pins}"])
            try:
                check(browser, config_path, config, expect)
            finally:
                browser.close()
    except Exception as exc:
        frames = [frame for frame in traceback.extract_tb(exc.__traceback__) if frame.filename == __file__]
        where = f"{frames[-1].name}:{frames[-1].lineno}" if frames else "setup"
        print(f"FAIL console connection workflow at {where}")
        return 1
    print("PASS console connection workflow on disposable local fixture")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
