# Terminal lifecycle roundtrip fixture

Each link owns a private in-memory MessageChannel. Both ports accept only the fixture string generated from code point U+25C6. The link allows one outstanding receipt and resolves it to null on invalidation. The lifecycle checks the window token by identity and verifies the current ownership revision, assignee, organization, target, and approval generation.

Resume requires an explicit grant for the current pending attempt. The new window gets its own link, even when it reuses the old window ID. Audit assertions check the exact approval, start, and end summaries. Fixture payloads and receipts stay on the channel.

From the repository root, run:

```sh
node --test client/tests/terminal-link.test.ts client/tests/terminal-resume-roundtrip.test.ts client/tests/terminal-lifecycle.test.ts client/tests/terminal-ownership.test.ts
```

The client assignment fixture passes an explicit registration to the real
`TerminalSession`. It uses a fake session link that reports only command counts
and terminal attempt identifiers. A synthetic symbol exercises the existing
input callback. There is no terminal mount, keyboard injection, shell, or payload
capture. The ownership panel reflects expiry after the client checks the current
deadline. Managed restart requires a new scoped session.

From the repository root, run the assignment tests and offline browser fixture:

```sh
node --test client/tests/terminal-assignment.test.ts client/tests/terminal-lifecycle.test.ts client/tests/terminal-resume-roundtrip.test.ts
python3 client/tests/browser/check_terminal_ownership.py
```
