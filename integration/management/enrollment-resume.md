# PRD-527 · Managed enrollment restart recovery

Use `createRestartableEnrollment(options, saveIntent)` for a new attempt. The
check adapter waits for `saveIntent` to durably commit before dispatch. The
caller must use an access-controlled store and retain the intent for its own
attempt and operator across restarts. The intent contains the signed bootstrap
binding and window, issuance timestamps, and the local dispatch lower bound.
It contains no code, request signature, nonce, or key bytes. Save failure stops
dispatch. A committed intent alone does not establish that a request was sent.

After a restart, load that intent and call `resumeManagedEnrollment(options,
intent)`. Supply current trusted bootstrap data, a freshly opened authoritative
registry, the original operator, and readers for active installation and first
receipt. Keep the signed package and its current trust pin available through
recovery. The recovery path requires the package to remain valid and binds the
consumed status to current approval, actor and proof through the registry.
Installation evidence must identify the actual active device, generation,
approved key and revision. Return pending when the original intent, current
evidence, or first receipt cannot be confirmed.

Recovery only observes progress. The enrollment status reader retains its
normal SQLite access audit. Recovery never issues a code, resends a check,
requests registration, or submits a report. The independent installation and
reporting paths can make progress between reads. As with the original rollout,
a matching first sequence and a receipt timestamp at or after consumption are
required. An expired package or changed lineage needs a separate operator
decision.

The interruption fixtures use temporary SQLite databases, an in-process
development endpoint and local Ed25519 keys. They abandon the original
attempt after modeled interruption points, then close and reopen the registry
connections and read the intent from disk. The installation fixture stores its
approval/key lineage beside the real active installation and first receipt.
The fixtures do not launch or kill a child process.
