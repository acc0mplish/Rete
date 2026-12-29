# PRD-603 synthetic protection delivery

The existing KLIC panel runs in offline Chrome at 320 CSS pixels for English
and Korean. Screen and input are names for synthetic confirmation modes.

- Both modes must confirm on one binding before a ticket can deliver once.
- Revoke, onsite release, disconnect, unsupported, denied, and explicit expiry
  discard queued tickets. The fixture supplies the expiry event.
- Acknowledging pressed or occupied clears only that resource. Both
  acknowledgements are required before cleanup completes.
- Old or foreign bindings cannot confirm, expire, acknowledge, or deliver for
  the current binding.

Run from the worktree root with local dependencies and Chrome already installed.

```zsh
node --test client/tests/protection-delivery.test.ts client/tests/protection-recovery.test.ts
source /Users/yong/DEV/Rete/.local/rete-forge/activate && python3 -B client/tests/browser/check_protection_delivery.py
```

The legacy protection unit tests and browser fixture still send an aggregate
release acknowledgement. They require migration to the two named signals.
