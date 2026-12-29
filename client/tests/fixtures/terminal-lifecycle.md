# Terminal lifecycle roundtrip fixture

Each link owns a private in-memory MessageChannel. Both ports accept only the fixture string generated from code point U+25C6. The link allows one outstanding receipt and resolves it to null on invalidation. The lifecycle checks the window token by identity and verifies the current ownership revision, assignee, organization, target, and approval generation.

Resume requires an explicit grant for the current pending attempt. The new window gets its own link, even when it reuses the old window ID. Audit assertions check the exact approval, start, and end summaries. Fixture payloads and receipts stay on the channel.

From the repository root, run:

```sh
node --test client/tests/terminal-link.test.ts client/tests/terminal-resume-roundtrip.test.ts client/tests/terminal-lifecycle.test.ts client/tests/terminal-ownership.test.ts
```
