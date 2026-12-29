# PRD-536 macOS power lifecycle

Run from the repository root on macOS with Google Chrome, Python Playwright,
Node, and the existing client dependencies installed. Use unoptimized Python.

Use the absolute path to the compiled `rete_lib` test executable. If a fresh
executable is needed, prepare it with an authorized Cargo invocation in a
DEV-Cache shell. Set `RETE_FORGE_ACTIVATE` to the repository's local
`.local/rete-forge/activate` path.

```sh
source "${RETE_FORGE_ACTIVATE:?Set the activation script path}" &&
  cargo test --offline --manifest-path client/src-tauri/Cargo.toml --lib --no-run
```

Set `RETE_HOLD_TEST_EXE` to the lib test executable path printed by Cargo.
Run the browser workflow with DEV-Cache activation in the same shell.

```sh
source "${RETE_FORGE_ACTIVATE:?Set the activation script path}" &&
  python3 client/tests/browser/check_power_lifecycle.py "${RETE_HOLD_TEST_EXE:?Set the test executable path}"
```

The Python command loads the installed Vite dependency to bundle the browser
fixture in memory. It launches only the opt-in Rust test with
`--ignored --exact --nocapture` and sets `RETE_TEST_SYNTHETIC_HOLD=1` in that
child's environment. Chrome uses an isolated offline context with synthetic
session IDs. The page exposes separate consent and request controls. Only the
transport acquire and release calls cross the Playwright binding.

Expect zero matching assertions when denied or after consent alone, one while
the panel reports a hold, and zero after release, synchronous denial, session
end, and forced death of a second process while it holds an assertion.
The end and death counts are checked before the browser is told to disconnect
so a UI release cannot explain either drop. Each observation reads
`/usr/bin/pmset -g assertions` and reports only the count for the exact child
PID, assertion type, and reason. Cleanup reaps the child on errors and timeouts.

This covers the synthetic authority, real browser panel and transport adapter,
and temporary macOS assertion lifetime. Production transport and remote
sessions are outside this check.
