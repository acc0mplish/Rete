# PRD-531 chat artifact verification

Start at the repository root with Node.js 24 available, client dependencies
already installed from `client/package-lock.json`, and Python 3 with Playwright
and Google Chrome already installed. Run in the same shell:

```sh
chat_artifact_parent=$(mktemp -d) &&
  RETE_CHAT_ARTIFACT_DIR="$chat_artifact_parent/artifacts" node --test client/tests/session-chat-production.test.ts &&
  PYTHONDONTWRITEBYTECODE=1 python3 client/tests/browser/check_chat_profiles.py "$chat_artifact_parent/artifacts"
```

The artifact directory must be new. Set `RETE_CHAT_ARTIFACT_DIR` to retain
both builds for Chrome and inspection. The Node test uses a temporary
directory and removes it automatically when that variable is unset. Run with
the base Rete build environment, without custom build profiles or branding.

Both variants use `client/vite.config.ts` for a desktop frontend build and
retain the normal product HTML entry and route modules. The extra browser
entry consumes the real optional loader, chat boundary, UI and runtime in
the same executable graph. The Node test checks static and dynamic reachability,
chat source inclusion, and emitted chat copy and CSS. The browser check
reuses those emitted files and renders the browser entry in two separate
frames with a dedicated local MessageChannel.

Chrome checks a host question and controller reply, both sides of each
access gate and approval, stale port rejection, draft and history removal,
and a target change followed by a mismatched binding and a clean replacement.
The target lifecycle in this check is driven by the synthetic broker through
the chat runtime's close API. The normal product HTML entry does not mount
chat, and the browser check does not exercise production session routing,
remote delivery, or deployed policy sources.
