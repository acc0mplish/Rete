#!/usr/bin/env python3
"""Disposable local console support-ticket workflow regression."""
import argparse, json, re, traceback
from pathlib import Path
from check import require, sign_in, spki_pin
from console_device import bootstrap

ORIGIN = "https://console.localhost:30443"
ISSUER = "https://localhost:30449"
CALLBACK = ORIGIN + "/auth/callback"
OWNER, OTHER = "m1", "m3"
CODE = re.compile(r"(?<!\d)\d{6,8}(?!\d)|지원 (번호|코드)|Support code", re.I)
def is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)
def all_permissions_false(permissions):
    return (
        isinstance(permissions, dict)
        and bool(permissions)
        and permissions.get("allowViewScreen") is False
        and all(value is False for value in permissions.values())
    )
def no_auto_issue(ticket):
    require(ticket.get("consentState") == "none", "ticket create automatically issued consent")
    permissions = ticket.get("permissions")
    require(
        permissions is None or all_permissions_false(permissions),
        "ticket create automatically selected permissions",
    )

def issued_consent_matches(ticket, previous):
    require(ticket.get("id") == previous.get("id"), "issued consent changed ticket identity")
    owner = ticket.get("ownerId")
    require(
        isinstance(owner, str) and owner and owner == previous.get("ownerId"),
        "issued consent changed ticket owner",
    )
    require(
        is_int(ticket.get("version"))
        and is_int(previous.get("version"))
        and ticket["version"] == previous["version"] + 1,
        "issued consent version mismatch",
    )
    require(ticket.get("consentState") == "granted", "raw consentState is not granted")
    permissions = ticket.get("permissions")
    require(
        isinstance(permissions, dict)
        and permissions.get("allowViewScreen") is True
        and all(value is False for key, value in permissions.items() if key != "allowViewScreen"),
        "issued consent permissions must enable only allowViewScreen",
    )
    created, expires, code_expires = ticket.get("createdAt"), ticket.get("expiresAt"), ticket.get("codeExpiresAt")
    require(
        is_int(created) and is_int(expires) and is_int(code_expires)
        and created < code_expires <= expires,
        "codeExpiresAt must be inside consent lifetime",
    )

def ticket_of(body):
    ticket = body.get("ticket") if isinstance(body, dict) else None
    require(isinstance(ticket, dict), "ticket missing in response")
    return ticket

def listed_ticket(body, ticket_id):
    items = body.get("items") if isinstance(body, dict) else None
    require(isinstance(items, list), "staff ticket list items missing")
    matches = [
        entry for entry in items
        if isinstance(entry, dict) and entry.get("id") == ticket_id
    ]
    require(len(matches) == 1, "reloaded ticket missing or duplicated in staff list")
    return matches[0]

def require_displayed_invite_code(page, invite_body):
    issued_code = invite_body.get("agentCode") if isinstance(invite_body, dict) else None
    code_nodes = page.locator(
        '[data-testid="ticket-invite-result"] .support-tickets__agent-code, '
        '[data-testid="ticket-invite-result"] [data-testid="ticket-agent-code"]'
    )
    shown_code = None
    if (
        isinstance(issued_code, str)
        and re.fullmatch(r"[0-9]{6}", issued_code) is not None
        and code_nodes.count() == 1
        and code_nodes.is_visible()
    ):
        shown_code = code_nodes.inner_text()
    require(
        isinstance(shown_code, str)
        and re.fullmatch(r"[0-9]{6}", shown_code) is not None
        and shown_code == issued_code,
        "displayed invite code check failed",
    )
    return shown_code

def check(browser, origin, expect):
    contexts = []
    customer_options = {"locale": "ko-KR", "viewport": {"width": 1280, "height": 800}}
    try:
        for options in ({}, {}, customer_options):
            contexts.append(browser.new_context(**options))
        p, q, v = (context.new_page() for context in contexts)
        sign_in(p, origin, "u1")
        user, _ = bootstrap(p)
        require(user["principal"]["id"] == OWNER and user["principal"]["role"] == "admin", "u1 must be local admin m1")
        sign_in(q, origin, "u3")
        u3, _ = bootstrap(q)
        require(u3["principal"]["id"] == OTHER and u3["principal"]["role"] == "admin", "u3 must be local admin m3")
        v.goto(origin + "/customer/")
        v.set_default_timeout(10500)
        issue_requests = []
        def watch_issue(page):
            def on_request(request):
                if not request.url.endswith("/api/support/ticket"):
                    return
                try:
                    data = request.post_data_json
                except Exception:
                    return
                if isinstance(data, dict) and data.get("action") == "issue":
                    issue_requests.append(True)
            page.on("request", on_request)
        watch_issue(v)
        support_calls, WRITE_ACTIONS = [], {"create", "issue", "revoke", "cancel"}
        def watch_support(page):
            def on_request(request):
                if not request.url.endswith("/api/support/ticket"):
                    return
                try:
                    data = request.post_data_json
                except Exception:
                    return
                if isinstance(data, dict) and isinstance(data.get("action"), str):
                    support_calls.append(data["action"])
            page.on("request", on_request)
        watch_support(v)
        def writes():
            return sum(1 for action in support_calls if action in WRITE_ACTIONS)
        def t(name):
            return v.get_by_test_id(name)
        def row(page):
            return page.get_by_test_id("ticket-row-" + item["id"])
        def bt(page, key):
            return row(page).get_by_test_id("ticket-" + key)
        def act(name, action, expected=200):
            with v.expect_response(
                lambda r: r.url.endswith("/api/support/ticket") and r.request.post_data_json.get("action") == action,
                timeout=9000,
            ) as raw:
                t(name).click(timeout=7000)
            response = raw.value
            status = response.status
            if expected == "blocked":
                require(400 <= status < 500, f"customer {action} was not blocked (HTTP {status})")
                return None
            require(status == expected, f"customer {action} HTTP {status} (expected {expected})")
            return response.json()
        def op(page, action, selector):
            with page.expect_response(
                lambda r: r.url.endswith("/api/management/support-tickets") and r.request.post_data_json.get("action") == action,
                timeout=9000,
            ) as raw:
                selector.click(timeout=7000)
            response = raw.value
            require(response.status == 200, f"staff {action} HTTP {response.status}")
            return response.json()
        def reload(page):
            return op(page, "list", page.get_by_test_id("ticket-refresh"))
        def open_list(page):
            if page.url.split("#", 1)[-1] == "/console/support":
                reload(page)
            else:
                page.goto(origin + "/#/console/support")
            expect(page.get_by_test_id("support-tickets")).to_be_visible(timeout=8000); expect(row(page)).to_be_visible(timeout=9000)
        def no_secret(ticket):
            text = v.locator("body").inner_text()
            require(ticket["id"] not in text, "ticket identifier visible to customer")
            require(not CODE.search(text), "support code visible to customer")
        def no_portal_secret(ticket):
            require(ticket["id"] not in v.locator("body").inner_text(), "ticket identifier visible on support portal")
            receipt = t("support-ticket-receipt")
            expect(receipt).to_be_visible(timeout=9000)
            require(not CODE.search(receipt.inner_text()), "support code visible on support portal")
        def create_ticket():
            if not t("client-fruit-banana").is_visible(): v.goto(origin + "/customer/")
            t("client-fruit-banana").click()
            body = act("customer-client-submit-ticket", "create")
            ticket = ticket_of(body)
            no_auto_issue(ticket)
            no_secret(ticket)
            return body, ticket
        def blocked_issue():
            require(not issue_requests, "customer issued consent before claim")
            button = t("customer-consent-issue")
            if button.count():
                expect(button).to_be_disabled(timeout=3000)
            require(not issue_requests, "customer issued consent before claim")
        def customer_action(action, key):
            button = t(key)
            expect(button).to_be_visible(timeout=8000)
            expect(button).to_be_enabled(timeout=8000)
            return act(key, action)
        def wait_terminal(state):
            v.wait_for_function(
                """(state) => {
                    const stateEl = document.querySelector('[data-testid="customer-ticket-state"]');
                    if (stateEl) return stateEl.getAttribute('data-state') === state;
                    const cancel = document.querySelector('[data-testid="customer-ticket-cancel"]');
                    return !cancel || cancel.hidden || cancel.disabled;
                }""",
                arg=state,
                timeout=13000,
            )
        def pageshow_404_recovery(page, state_key, error_key, submit_key, retry_key, state, ticket, private):
            endpoint = origin + "/api/support/ticket"
            injected = []
            def fail_status(route):
                request = route.request
                try:
                    data = request.post_data_json
                except Exception:
                    data = None
                if request.url == endpoint and isinstance(data, dict) and data.get("action") == "status":
                    injected.append(True)
                    route.fulfill(
                        status=404,
                        content_type="application/json",
                        body=json.dumps({"error": "simulated temporary status failure"}),
                    )
                else:
                    route.continue_()
            expect(page.get_by_test_id(state_key)).to_be_visible(timeout=9000)
            before = writes()
            page.route(endpoint, fail_status)
            try:
                print(
                    "SIMULATED persisted pageshow + test-injected 404 for status on "
                    + page.url + " (not native browser BFCache)"
                )
                with page.expect_response(
                    lambda r: r.url == endpoint
                    and r.request.post_data_json.get("action") == "status"
                    and r.status == 404,
                    timeout=9000,
                ) as failed:
                    dispatched = page.evaluate(
                        """() => {
                            let event;
                            try { event = new PageTransitionEvent('pageshow', { persisted: true }); }
                            catch (_) { event = new Event('pageshow'); }
                            if (!event.persisted) Object.defineProperty(event, 'persisted', { value: true });
                            window.dispatchEvent(event);
                            return event.persisted === true;
                        }"""
                    )
                require(dispatched is True, "simulated persisted pageshow was not dispatched")
                require(injected, "temporary status 404 was not injected")
                require(failed.value.status == 404, "temporary status response was not 404")
                expect(page.get_by_test_id(state_key)).to_be_hidden(timeout=9000)
                expect(page.get_by_test_id(error_key)).to_be_visible(timeout=9000)
                submit = page.get_by_test_id(submit_key)
                expect(submit).to_be_visible(timeout=5000)
                expect(submit).to_be_disabled(timeout=5000)
                retry = page.get_by_test_id(retry_key)
                expect(retry).to_be_visible(timeout=9000)
                expect(retry).to_be_enabled(timeout=9000)
            finally:
                page.unroute(endpoint, fail_status)
            with page.expect_response(
                lambda r: r.url == endpoint
                and r.request.post_data_json.get("action") == "status",
                timeout=9000,
            ) as retried:
                page.get_by_test_id(retry_key).click(timeout=7000)
            response = retried.value
            require(response.status == 200, f"explicit retry HTTP {response.status}")
            recovered = ticket_of(response.json())
            require(recovered.get("id") == ticket["id"], "retry reread a different ticket")
            require(recovered.get("state") == state, "retry lost terminal ticket state")
            require(recovered.get("hostState") == "stopping", "retry lost host stopping state")
            expect(page.get_by_test_id(state_key)).to_be_visible(timeout=9000)
            expect(page.get_by_test_id(state_key)).to_have_attribute("data-state", state, timeout=9000)
            expect(page.get_by_test_id(error_key)).to_be_hidden(timeout=9000)
            private(ticket)
            require(writes() == before, "status recovery performed a new write")
        _, pre_ticket = create_ticket()
        require(pre_ticket.get("state") == "waiting", "initial cancel ticket was not waiting")
        require(pre_ticket.get("hostState") == "none", "waiting pre-host ticket hostState must be none")
        pre_cancel_body = customer_action("cancel", "customer-ticket-cancel")
        pre_cancelled = ticket_of(pre_cancel_body)
        require(pre_cancelled.get("id") == pre_ticket["id"], "initial cancel changed ticket identity")
        require(pre_cancelled.get("state") in {"canceled", "cancelled"}, "initial ticket did not cancel")
        require(pre_cancelled.get("hostState") == "none", "cancelled pre-host ticket hostState changed")
        wait_terminal(pre_cancelled["state"])
        expect(t("customer-client-submit-ticket")).to_be_enabled(timeout=9000)
        no_secret(pre_cancelled)
        body, item = create_ticket()
        require(item["id"] != pre_ticket["id"], "new ticket reused the cancelled pre-host ticket")
        blocked_issue()
        require(item.get("state") == "waiting" and not item.get("ownerId"),
                "first ticket was not waiting unassigned before staff action")
        before_writes = writes()
        v.goto(origin + "/support/")
        expect(t("support-ticket-receipt")).to_be_visible(timeout=9000)
        expect(t("support-ticket-state")).to_have_attribute("data-state", "waiting", timeout=9000)
        no_portal_secret(item)
        require(writes() == before_writes, "support portal opening waiting ticket wrote to the server")
        print("SIMULATED BFCache event: dispatched persisted pageshow on /support/ (not a native browser BFCache traversal)")
        with v.expect_response(
            lambda r: r.url.endswith("/api/support/ticket")
            and r.request.post_data_json.get("action") == "status",
            timeout=9000,
        ) as restored_raw:
            dispatched = v.evaluate(
                """() => {
                    let event;
                    try { event = new PageTransitionEvent('pageshow', { persisted: true }); }
                    catch (_) { event = new Event('pageshow'); }
                    if (!event.persisted) Object.defineProperty(event, 'persisted', { value: true });
                    window.dispatchEvent(event);
                    return event.persisted === true;
                }"""
            )
        require(dispatched is True, "simulated persisted pageshow was not dispatched")
        restored_response = restored_raw.value
        require(restored_response.status == 200, f"support portal recovery HTTP {restored_response.status}")
        recovered = ticket_of(restored_response.json())
        require(recovered.get("id") == item["id"], "support portal recovery reread a different request")
        expect(t("support-ticket-receipt")).to_be_visible(timeout=9000)
        expect(t("support-ticket-state")).to_have_attribute("data-state", "waiting", timeout=9000)
        no_portal_secret(item)
        require(writes() == before_writes, "support portal recovery performed a duplicate write")
        v.goto(origin + "/customer/")
        expect(t("customer-ticket-state")).to_have_attribute("data-state", "waiting", timeout=13000)
        no_secret(item)
        require(writes() == before_writes, "returning to customer client wrote a new request")
        blocked_issue()
        open_list(p); open_list(q)
        listing = reload(p)
        require(
            isinstance(listing, dict)
            and "hostStartAvailable" in listing
            and isinstance(listing["hostStartAvailable"], bool),
            "staff ticket list missing exact top-level hostStartAvailable boolean",
        )
        host_start_available = listing["hostStartAvailable"]
        if not host_start_available:
            require(
                listing["hostStartAvailable"] is False,
                "default staff ticket list hostStartAvailable must be exactly false",
            )
        take = ticket_of(op(p, "claim", bt(p, "claim")))
        require(take["ownerId"] == OWNER, "claim owner mismatch")
        expect(row(p)).to_have_attribute("data-owner", "self")
        reload(q)
        expect(row(q)).to_have_attribute("data-owner", "other")
        expect(bt(q, "start")).to_have_count(0)
        expect(t("customer-ticket-state")).to_have_attribute("data-state", "assigned", timeout=11000)
        reload(p)
        if bt(p, "start").count(): expect(bt(p, "start")).to_be_disabled()
        t("customer-perm-allowViewScreen").click()
        consent_body = act("customer-consent-issue", "issue")
        consent = ticket_of(consent_body)
        issued_consent_matches(consent, take)
        reload(p)
        if host_start_available:
            expect(bt(p, "start")).to_be_enabled(timeout=8000)
            started = ticket_of(op(p, "start", bt(p, "start")))
            require(started["hostState"] == "starting", "host did not enter starting")
        else:
            start_button = bt(p, "start")
            expect(start_button).to_be_visible(timeout=8000)
            expect(start_button).to_be_disabled(timeout=8000)
            notice = row(p).get_by_test_id("ticket-host-unavailable")
            expect(notice).to_be_visible(timeout=8000)
            notice_text = notice.inner_text().strip()
            require(bool(notice_text), "host unavailable notice is not localized")
            require(
                not re.fullmatch(r"[\w.-]+\.[\w.-]+", notice_text),
                "host unavailable notice shows a raw localization key",
            )
            current_user, current_state = bootstrap(p)
            require(
                current_user["principal"]["id"] == OWNER
                and current_user["principal"]["role"] == "admin",
                "owner session before start denial is not local admin m1",
            )
            endpoint = origin + "/api/management/support-tickets"
            denial = p.evaluate(
                """async ({endpoint, scope, id, version}) => {
                    const response = await fetch(endpoint, {
                        method: 'POST',
                        credentials: 'include',
                        headers: {
                            'Content-Type': 'application/json',
                            'X-Rete-Scope-Revision': scope,
                        },
                        body: JSON.stringify({action: 'start', id, version}),
                    });
                    let body = null;
                    try { body = await response.json(); } catch (_) {}
                    return {status: response.status, body};
                }""",
                {
                    "endpoint": endpoint,
                    "scope": current_state["scope"],
                    "id": item["id"],
                    "version": consent["version"],
                },
            )
            require(
                isinstance(denial, dict) and denial.get("status") == 503,
                f"owner start denial HTTP {denial.get('status') if isinstance(denial, dict) else denial} (expected 503)",
            )
            denial_body = denial.get("body")
            require(isinstance(denial_body, dict), "owner start denial did not return JSON")
            require(
                denial_body.get("error") == "host-unavailable"
                or denial_body.get("code") == "host-unavailable",
                "owner start denial missing host-unavailable code",
            )
            latest_listing = reload(p)
            latest = listed_ticket(latest_listing, item["id"])
            require(latest.get("state") == "assigned", "denied start mutated ticket state")
            require(latest.get("ownerId") == OWNER, "denied start changed ticket owner")
            require(
                latest.get("version") == consent["version"],
                "denied start changed the granted consent version",
            )
            require(latest.get("consentState") == "granted", "denied start changed granted consent")
            latest_permissions = latest.get("permissions")
            require(
                isinstance(latest_permissions, dict)
                and latest_permissions.get("allowViewScreen") is True
                and all(
                    value is False
                    for key, value in latest_permissions.items()
                    if key != "allowViewScreen"
                ),
                "denied start changed granted permissions",
            )
            require(latest.get("hostState") == "none", "denied start changed host state")
            expect(bt(p, "start")).to_be_disabled(timeout=8000)
            expect(t("customer-ticket-state")).to_have_attribute("data-state", "assigned", timeout=11000)
        selector = bt(p, "to")
        expect(selector).to_be_visible()
        require(selector.locator("option[value='m1']").count() == 0, "handoff offered current owner")
        require(selector.locator("option[value='m3']").count() == 1, "handoff target missing")
        selector.select_option("m3")
        moved_body = op(p, "handoff", bt(p, "handoff"))
        moved = ticket_of(moved_body)
        require(moved["ownerId"] == OTHER, "handoff owner mismatch")
        if host_start_available:
            require(moved["hostState"] == "stopping", "handoff must leave host stopping without proof")
        else:
            require(moved["hostState"] == "none", "handoff without host changed host state")
            require(
                moved.get("consentState") in {"none", "revoked"},
                "handoff kept granted consent",
            )
        moved_permissions = moved.get("permissions")
        require(all_permissions_false(moved_permissions),
                "handoff kept local permission selection")
        expect(row(p)).to_have_attribute("data-owner", "other")
        expect(row(p).locator(".support-tickets__details")).to_have_count(0)
        reload(q)
        expect(row(q)).to_have_attribute("data-owner", "self")
        expect(t("customer-ticket-handoff")).to_be_visible(timeout=12500)
        no_secret(item)
        closed_body = op(q, "close", bt(q, "close"))
        closed = ticket_of(closed_body)
        require(closed["state"] == "closed", "workflow did not close")
        if host_start_available:
            require(closed["hostState"] == "stopping", "workflow close reported host stopped without proof")
        else:
            require(closed["hostState"] == "none", "workflow close reported a phantom host stop")
        expect(t("customer-ticket-state")).to_have_attribute("data-state", "closed", timeout=13000)
        no_secret(item)
        submit = t("customer-client-submit-ticket")
        if host_start_available:
            if submit.count():
                expect(submit).to_be_disabled(timeout=3000)
            pageshow_404_recovery(
                v, "customer-ticket-state", "customer-ticket-error",
                "customer-client-submit-ticket", "customer-ticket-refresh",
                closed["state"], item, no_secret,
            )
            if closed.get("state") in {"closed", "cancelled", "expired"} and closed.get("hostState") in {"stopping", "failed"}:
                before_writes = writes()
                v.goto(origin + "/support/")
                expect(t("support-ticket-receipt")).to_be_visible(timeout=9000)
                expect(t("support-ticket-state")).to_have_attribute("data-state", closed["state"], timeout=9000)
                require(
                    t("support-ticket-state").inner_text().strip()
                    in {"기기 종료 확인 대기 중", "Waiting for device stop confirmation"},
                    "support portal did not clearly show pending host stop",
                )
                receipt_text = t("support-ticket-receipt").inner_text()
                require(
                    "기기 종료가 확인될 때까지 새 요청을 시작할 수 없습니다" in receipt_text
                    or "You can't start a new request until the stop is confirmed" in receipt_text,
                    "support portal did not explain pending host stop",
                )
                refresh = t("refresh-ticket-btn")
                expect(refresh).to_be_visible(timeout=5000)
                expect(refresh).to_be_enabled(timeout=9000)
                new_ticket = t("new-ticket-btn")
                expect(new_ticket).to_be_visible(timeout=5000)
                expect(new_ticket).to_be_disabled(timeout=5000)
                no_portal_secret(item)
                require(writes() == before_writes, "support portal terminal ticket performed a new write")
                pageshow_404_recovery(
                    v, "support-ticket-state", "ticket-error",
                    "submit-customer-support-btn", "reload-ticket-btn",
                    closed["state"], item, no_portal_secret,
                )
        else:
            if submit.count():
                expect(submit).to_be_enabled(timeout=9000)
        first_id = item["id"]
        second_context = browser.new_context(**customer_options)
        contexts.append(second_context)
        v = second_context.new_page()
        v.goto(origin + "/customer/")
        v.set_default_timeout(10500)
        _, second = create_ticket()
        require(second["id"] != first_id, "second ticket reused first ticket")
        item = second
        open_list(p)
        second_take = ticket_of(op(p, "claim", bt(p, "claim")))
        require(second_take["ownerId"] == OWNER, "second claim owner mismatch")
        expect(t("customer-ticket-state")).to_have_attribute("data-state", "assigned", timeout=11000)
        t("customer-perm-allowViewScreen").click()
        second_consent_body = act("customer-consent-issue", "issue")
        second_consent = ticket_of(second_consent_body)
        issued_consent_matches(second_consent, second_take)
        no_secret(second)
        reload(p)
        revoke_body = customer_action("revoke", "customer-consent-revoke")
        revoked = ticket_of(revoke_body)
        require(
            revoked.get("id") == second["id"] == second_consent.get("id"),
            "revoke changed ticket identity",
        )
        require(revoked.get("ownerId") == second_take["ownerId"], "revoke changed ticket owner")
        require(revoked.get("consentState") == "revoked", "revoke did not mark consent revoked")
        require(
            is_int(revoked.get("version"))
            and is_int(second_consent.get("version"))
            and revoked["version"] > second_consent["version"],
            "revoke did not advance ticket version",
        )
        revoked_permissions = revoked.get("permissions")
        require(
            all_permissions_false(revoked_permissions),
            "revoked consent still has effective permissions",
        )
        no_secret(second)
        reload(p)
        expect(row(p)).to_be_visible(timeout=9000)
        expect(row(p)).to_have_attribute("data-owner", "self")
        start_button = bt(p, "start")
        if start_button.count():
            expect(start_button).to_be_disabled(timeout=8000)
        cancel_body = customer_action("cancel", "customer-ticket-cancel")
        cancelled = ticket_of(cancel_body)
        require(cancelled.get("id") == second["id"], "cancel changed ticket identity")
        require(cancelled.get("state") in {"canceled", "cancelled"}, "second ticket did not cancel")
        wait_terminal(cancelled["state"])
        no_secret(second)
        reload(p)
        invite_button = p.get_by_test_id("ticket-invite")
        expect(invite_button).to_be_visible(timeout=8000)
        expect(invite_button).to_be_enabled(timeout=8000)
        invite_body = op(p, "invite", invite_button)
        require(isinstance(invite_body, dict), "staff invite response is not a top-level object")
        invite_code = invite_body.get("agentCode")
        require(
            isinstance(invite_code, str) and re.fullmatch(r"[0-9]{6}", invite_code) is not None,
            "staff invite agentCode must be a six-digit string",
        )
        require(is_int(invite_body.get("expiresAt")), "staff invite expiresAt must be a number")
        expect(p.get_by_test_id("ticket-invite-result")).to_be_visible(timeout=9000)
        require_displayed_invite_code(p, invite_body)
        reload(p)
        expect(p.get_by_test_id("ticket-invite-result")).to_be_visible(timeout=9000)
        verified_displayed_code = require_displayed_invite_code(p, invite_body)
        require(
            v.evaluate("() => window.location.origin") == origin,
            "second customer page is not on the disposable local origin",
        )
        invited_result = v.evaluate(
            """async ({agentCode}) => {
                const response = await fetch('/api/support/ticket', {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({
                        action: 'create',
                        key: crypto.randomUUID(),
                        topic: 'apple',
                        agentCode,
                    }),
                });
                let body = null;
                try { body = await response.json(); } catch (_) {}
                return {status: response.status, body};
            }""",
            {"agentCode": verified_displayed_code},
        )
        require(
            isinstance(invited_result, dict) and invited_result.get("status") == 200,
            "invited customer create was not HTTP 200",
        )
        invited = ticket_of(invited_result.get("body"))
        no_auto_issue(invited)
        require(invited["id"] != second["id"], "invited ticket reused the canceled ticket")
        invited_listing = reload(p)
        invited_listed = listed_ticket(invited_listing, invited["id"])
        require(
            invited_listed.get("ownerId") == OWNER
            and invited_listed.get("state") == "assigned",
            "staff refresh did not show invite-assigned ticket",
        )
        require(
            invited_listed.get("hostState") == "none",
            "invite-assigned ticket started the host without an explicit start",
        )
        invited_row = p.get_by_test_id("ticket-row-" + invited["id"])
        expect(invited_row).to_be_visible(timeout=9000)
        expect(invited_row).to_have_attribute("data-owner", "self", timeout=9000)
        expect(p.get_by_test_id("ticket-invite-result")).to_be_hidden(timeout=9000)
        return host_start_available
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
        origin = config.get("origin")
        require(origin == ORIGIN, "config origin is not the disposable console origin")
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
            try: host_start_available = check(browser, origin, expect)
            finally: browser.close()
    except Exception as exc:
        frames = [frame for frame in traceback.extract_tb(exc.__traceback__) if frame.filename == __file__]
        where = f"{frames[-1].name}:{frames[-1].lineno}" if frames else "setup"
        print(f"FAIL console support workflow at {where}")
        return 1
    if host_start_available:
        print(
            "PASS console support workflow on disposable local fixture; "
            "hostStartAvailable=true branch verified (physical host execution not asserted)"
        )
    else:
        print(
            "PASS console support workflow on disposable local fixture; "
            "native host unavailable correctly blocked, host execution NOT TESTED"
        )
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
