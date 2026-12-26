# M1 host intake boundary and state cleanup

- Date: 2026-12-26
- Baseline: `5caab5e` (main, 2026-12-26)
- Scope: `client/src-tauri/src/host/m1.rs`, `client/src-tauri/src/host/gate.rs`,
  `client/src-tauri/src/lib.rs` and the `client/src-tauri/Cargo.toml` feature
  gate. Normative M1 sources remain PRD-1/2/3; this note records the trusted
  caller boundary implemented by the host seam.

## 1. In-process APIs are the trusted production boundary

`HostM1` and `DesktopGate` in-process methods are the production seam for
trusted host/service callers:

- `HostM1`: `receive_policy_bundle` / `receive_policy_bundle_intake`,
  `apply_approval_outcome` / `apply_approval_intake`, `consume_grant`,
  `release_tracked_grant`, `expire_tracked_grants`, `prune`, `end_session`,
  `end_all_sessions`, `apply_policy_decision`, `evaluate_policy_decision`,
  `propagate_policy_stale`
- `DesktopGate`: the same seam exposed as a facade;
  `release_grant` delegates to `HostM1::release_tracked_grant` and
  `expire_grants` delegates to `HostM1::expire_tracked_grants` (alongside
  `receive_policy_bundle` / `receive_policy_bundle_intake`,
  `apply_approval_outcome` / `apply_approval_intake`, `consume_grant`, `prune`,
  `end_session`, `end_all_sessions`, `apply_policy_decision`,
  `evaluate_policy_decision`, `propagate_policy_stale`)

They perform no caller authentication themselves. A future policy/approval
feed must verify its own transport and pass already-verified inputs.
`receive_policy_bundle_intake` and `apply_approval_intake` accept explicit
organization pins, session ids and timestamps for fixture tests; they must not
be exposed as unauthenticated IPC to production webview JavaScript.

## 2. Fixture/debug-only Tauri IPC commands

The five host Tauri commands:

- `host_m1_receive_policy_bundle`
- `host_m1_apply_approval_outcome`
- `host_m1_consume_grant`
- `host_m1_release_grant`
- `host_m1_expire_grants`

are compiled only when **all** of the following hold:

1. the default-off Cargo feature `m1-fixture-intake` is enabled;
2. the build is a debug build (`debug_assertions`);
3. the profile is neither `profile-controller` nor `profile-agent`.

Release production builds with default features therefore register no HostM1
IPC command. The commands trust caller-provided organization pins, public
keys, session ids, request ids and `now`; they are fixtures for desktop
exercises, not an authenticated trust input. The controller and agent profile
checks keep compiling without the feature. To exercise the fixture commands in
tests:

```sh
# from client/src-tauri/ (matching the contributor test layout in docs/development.md)
cargo test --lib --features m1-fixture-intake
# or from the repository root / CI style:
cargo test --manifest-path client/src-tauri/Cargo.toml --lib --features m1-fixture-intake
```

Fixture-command tests are gated with the same `debug_assertions` + feature +
profile predicate. Contributor test commands are documented in
`docs/development.md`; CI runs the locked
`cargo test --manifest-path client/src-tauri/Cargo.toml --lib --locked`.

## 3. Fresh grant consumption transitions Pending to Allow

`HostM1::consume_grant` returning a fresh `Allowed` verdict marks the tracked
grant consumed and, when the tracked session/module scope is still `Pending`,
applies `Decision::allow(pending_constraints)` to that scope and publishes
`EnforcementSignal::PolicyDecision { decision: Allow, .. }`. A cached or future
snapshot therefore sees the verified Allow instead of a stale Pending decision.
Replay (`AlreadyConsumed`), cancellation, binding mismatch, expiry and ledger
errors still fail closed to `approval_denied` with `ApprovalExpired`. Grants
that were already transitioned by `apply_approval_outcome`/`apply_approval_intake`
do not emit a duplicate consumption signal.

The host emits the verified Allow signal; active-snapshot transition on receipt
belongs to the session enforcement consumer (`SnapshotSupervisor::on_signal`).

## 4. Bounded session-keyed state

Session-scoped cached decisions, stale-policy entries and tracked grants are
bounded by explicit lifecycle cleanup rather than unbounded growth:

- `HostM1::end_session(session_id)` drops session-keyed decisions, stale state
  and tracked grants for the ended session. `DesktopGate::end_session` exposes
  it and `HostEvents::ended` invokes it for every finished session.
- `HostM1::end_all_sessions()` drops every session-scoped entry when the host
  loses all sessions (wired to `HostEvents::offline`).
- `HostM1::prune(now)` / `DesktopGate::prune(now)` is the periodic bounded
  sweep for expired tracked grants (pending or consumed), using the same
  fail-closed expiry and ledger cancellation path as
  `HostM1::expire_tracked_grants` (exposed on `DesktopGate` as
  `expire_grants`).
- Consumed grants remain tracked until their `expires_at` so grant expiry still
  terminates an active Allow snapshot; session cleanup and the expiry sweep are
  what bound them. Host-wide policy decisions, host-wide stale state and the
  persistent grant ledger are retained.
