# Synthetic print exchange

Use one host responder and one controller handoff per paired adapter lifetime. The controller passes the handoff load and sink to the existing SessionPrint panel. Only its consent action starts a load and only queue approval invokes the sink. Its cancel action discards the queue job even if the bridge returns later. A retry supersedes any pending handoff. The adapter must call invalidate on withdrawal or disconnect, including transient remote withdrawal, and update the panel's context. A synchronized adapter must report remote support and policy loss in the strict local print context.

The bridge carries a single scoped request and PDF response. Host consent is consumed per invocation in the controlled fixture. The responder accepts increasing IDs for its lifetime and one in-flight render. The controller waits up to five seconds for a single response. Both ends validate the reversed peer pair, session and epoch against live authority. Malformed or unauthorized requests leave the responder ID unchanged.

The queue creates a private identity object per job and passes it to the source
and sink. It stays local and never changes the PDF or its 8 MiB limit.
The handoff binds that object to one scoped request and retains the original
until release, invalidation or the next load. Only queue approval for the same
job and exact bytes under current authority can release the original once.
Adapters must invalidate when discarding the panel or abandoning review.

Run from the repository root with installed client dependencies, Node supporting TypeScript stripping, Chrome, Playwright and pypdf.

```sh
(
  cd client &&
  node --test tests/print-exchange.test.ts tests/session-print.test.ts tests/session-print-authority.test.ts tests/session-print-build.test.ts
)
python3 client/tests/browser/check_print_exchange.py
```

The browser checker generates one PDF with page.pdf on the host page and releases it through SessionPrint in a separate offline BrowserContext. Playwright relays only the fixture request and response. The checker covers denial, renewed consent, late delivery after cancellation, stale epoch, authority withdrawal at release, and one real controller download. It compares exact bytes and parses both PDFs for the fixed heading. The Vite test checks both retained modules under opt-in and exclusion under the default flag.
