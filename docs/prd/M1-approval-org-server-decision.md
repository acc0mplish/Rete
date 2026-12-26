# M1 remote approval organization-server decision (2026-12-25, accepted 2026-12-26)

- Scope: issue [#35](https://github.com/acc0mplish/Rete/issues/35) (`airhand-approval`), the open prerequisite in PRD-rest-categories.md chapter 20: "조직 서버 실체(원격 승인의 등록·폴링 상대): M1 착수 전 확정(M0-issues 5장). 미결."
- Status: **ACCEPTED (2026-12-26)**. The user accepted option A: the M1
  organization server entity is the configured external endpoint accessed
  through `ApprovalTransport`, verified with a deterministic fixture double;
  no hosted production server or HTTP binding is built in M1. This document
  records the accepted M1 scope and the exact boundary implemented by
  `crates/airhand-approval`; PRD-rest chapter 20 and appendix E marker status
  were updated to match the accepted decision, and the full decision record is
  `docs/prd/M2-decision-record.md` (D35). The production server/HTTP binding is
  tracked as a separate follow-up and is **not built or claimed done** here.
- Normative inputs: PRD-1 section 6 (`원격 승인`, `파라미터와 params_hash`,
  `grant와 채널`, `상한`), PRD-3 sections 9 and 11, PRD-3 section 16 (M1 row),
  PRD-rest-categories.md chapter 20 and appendix E, M0-issues.md chapter 5.

## 1. Accepted M1 decision (option A)

The M1 organization server entity is **the configured external approval
endpoint accessed through the `ApprovalTransport` port**. For M1 the endpoint
is an opaque configuration value (`Endpoint`), not a client-implemented HTTP
or RPC service.

M1 ships:

1. The host-side protocol and verification core in `crates/airhand-approval`:
   registration payload signing and server-side verification helper, the
   2-second polling loop and deadline handling, polling request
   authentication and reference server-side replay guard, administrator
   certificate verification, revocation-list verification and version
   tracking, approval decision signature verification, frozen polling-response
   codec, and grant consumption binding through the M1 audit ledger.
2. The transport boundary: `ApprovalTransport` plus opaque `Endpoint` in
   `src/transport.rs`, with `Endpoint` carried in `RemoteApprovalConfig`.
3. A deterministic fixture/double for M1 verification:
   `FixtureTransport`, deterministic fixture keys, fake clock, fake sleeper
   and sequential nonces in `tests/common/mod.rs`. The fixture transport is
   test-scoped, not a public production double.
4. Verification by `cargo test -p airhand-approval` against the fixture
   transport. PRD-3 section 16 already states that M1 has no registration or
   audit collection and that the M1 gate records fixture-based verification;
   this decision aligns the remote approval channel with that boundary.

M1 explicitly does **not** ship:

- a hosted or self-hosted production approval server process;
- a concrete HTTP, RPC, relay or socket binding for `Endpoint`;
- frozen registration-response bytes (PRD-1 section 6 freezes the
  registration payload but not a registration response);
- an issuer/onboarding service or operator workflow for organizations,
  device registration, administrator certificates or revocation-list
  publication.

Acceptance of option A (2026-12-26, `docs/prd/M2-decision-record.md` D35)
reduces the M1 deliverable to the host client protocol, the transport port and
the deterministic fixture double. The production server/binding is tracked as a
separate follow-up issue rather than blocking issue #35, and it is not claimed
built by this acceptance.

## 2. Boundary and API contract

### 2.1 Transport port (`crates/airhand-approval/src/transport.rs`)

```rust
pub trait ApprovalTransport {
    fn register(
        &mut self,
        endpoint: &Endpoint,
        registration_payload: &[u8],
    ) -> Result<(), TransportError>;

    fn poll(
        &mut self,
        endpoint: &Endpoint,
        poll_auth_payload: &[u8],
    ) -> Result<Vec<u8>, TransportError>;
}
```

- `Endpoint` is an opaque configured string. `airhand-approval` assigns it no
  URL, scheme, socket or authentication semantics; a future adapter decides
  how to interpret it. The `https://org.example/approval` value in tests is
  only a fixture label.
- The channel calls `register` once per `await_decision` attempt with the
  signed registration payload. `register` returns transport-level acceptance
  only (`Result<(), TransportError>`); no registration response bytes are
  defined or parsed in M1.
- The channel calls `poll` with a freshly signed polling authentication
  payload on the polling cadence until a verified decision or the deadline.
  `poll` returns the exact bytes of the frozen canonical CBOR polling
  response.
- Transport implementations map their network and server failures to
  `TransportError::{Unavailable, Rejected, Protocol}` (`src/error.rs`).

### 2.2 Registration payload (`src/registration.rs`)

- Canonical CBOR 9-element array
  `[request_id, org_id, host_key_hash, session_nonce, extension_id, params_raw, params_hash, expires_at, signature]`
  with types `bstr 16, bstr 16, bstr 32, bstr 16, u16, bstr, bstr 32, u64,
  bstr 64`.
- Signed by the host device registration key under domain
  `airhand-approval-register-v1`: domain string + `0x00` + u32 BE body length
  + canonical CBOR array of the first eight elements (array header rewritten
  to 8; signature excluded).
- `RegistrationPayload::verify_for_server(crypto, host_registration_public_key,
  expected_org_id, now)` is the reference fixture/server check: expected
  organization match, host key hash derivation match, canonical parameter map
  and hash match, terminal parameter schema when applicable, expiry
  (`now < expires_at`), and signature verification.
- Server-side `request_id` reuse and expired-registration resubmission
  rejection (PRD-1 section 6) are not implemented by this crate. They are
  represented by the transport contract `TransportError::Rejected`; a
  production server must enforce them later.

### 2.3 Polling request authentication (`src/poll_auth.rs`)

- Canonical CBOR 4-element array
  `[request_id, nonce, timestamp, signature]` with types `bstr 16, bstr 16,
  u64, bstr 64`; signed by the host device registration key under domain
  `airhand-approval-poll-v1` over the first three elements.
- `PollAuthPayload::sign` rejects the all-zero request ID and uses a fresh
  nonce supplied through the `PollNonceSource` port and the Unix-second
  timestamp from the `Clock` port.
- `PollReplayGuard` is the frozen server-side verification rule for M1
  fixtures and future server adapters. `authenticate` checks canonical CBOR,
  request ID, host key hash, signature, timestamp within +/-30 seconds, and
  nonce reuse; successful entries are stored for 60 seconds keyed by
  `(org_id, request_id, host_key_hash)`. A failed authentication does not
  consume the nonce. The guard is in-memory; durable or shared server nonce
  storage is left for later stages.

### 2.4 Polling response and verification (`src/response.rs`, `src/certificate.rs`, `src/revocation.rs`, `src/decision.rs`)

- Polling response: canonical CBOR 3-element array
  `[decision signature or null, admin certificate, revocation list]`.
- Administrator certificate: canonical CBOR 5-element array
  `[org_id, approver_key_id, admin_public_key, expires_at, signature]` under
  domain `airhand-admin-cert-v1`. Verification requires the certificate
  organization to equal both the pinned organization and the request
  organization, `approver_key_id` to equal `SHA-256(admin_public_key)` first
  16 bytes, a valid organization-key signature over the first four elements,
  and `now < expires_at`.
- Revocation list: canonical CBOR 4-element array
  `[issued_at, version, [approver_key_id], signature]` under domain
  `airhand-revocation-v1`; entries must be strictly sorted without
  duplicates. Verification requires the pinned organization signature, rejects
  future issuance, rejects lists older than 72 hours (exactly 72 hours is
  fresh), rejects lower versions as replay, accepts an identical same-version
  list idempotently, rejects a same-version list with different contents, and
  rejects an otherwise valid approval whose approver key is listed.
- Approval decision signature: wire array
  `[decision u8 (1=approve, 2=deny), approver_key_id, signature]`, verified
  with the administrator public key from the verified certificate under
  domain `airhand-approval-v1` over the nine-element body
  `[decision, approver_key_id, org_id, request_id, host_key_hash, session_nonce, extension_id, params_hash, expires_at]`.
  The decision must match the verified certificate approver key ID and every
  field is compared with the host's own request context.
- Request context construction and validation enforce a non-zero request ID,
  canonical CBOR parameter map, matching `params_hash`, 16 KiB size cap,
  nesting depth 4, and the frozen terminal parameter schema when the module
  name or extension ID identifies `terminal`. Parameter failures map to
  `temporarily_unavailable` in the caller.
- Domain strings remain the pre-rename `airhand-*` forms frozen by PRD-1
  section 6. `rete-*` dual acceptance belongs to the rename gate (PRD-rest
  appendix E) and is not enabled here.

### 2.5 Timeout, retry and failure assumptions (`src/client.rs`)

- Configuration defaults: `poll_interval_secs = 2`,
  `timeout_secs = 60` (`DEFAULT_POLL_INTERVAL_SECS`,
  `DEFAULT_APPROVAL_TIMEOUT_SECS`). Both must be positive or
  `ApprovalError::InvalidConfig` is returned before any transport call.
- The effective deadline is the earlier of the grant expiry
  (`context.expires_at`) and `timeout_origin + timeout_secs`, where
  `timeout_origin` is the M0-08 timeout origin supplied by the caller
  (intermediate-state entry for standalone sessions, Pending creation for
  desktop subsessions). When the two deadlines are equal, the cause is
  reported as `TimeoutCause::RequestExpired`.
- If the clock is already at or past the effective deadline, `await_decision`
  returns `RemoteApprovalOutcome::TimedOut` without calling `register` or
  `poll`.
- After a successful registration, the first poll is sent immediately; each
  following poll is spaced by `poll_interval_secs`, clamped to the remaining
  time before the deadline.
- A polling response whose evaluation time is at or after the deadline is
  discarded and produces `TimedOut` with reason `approval_denied`.
- Retry rules recorded by the implementation:
  - poll `TransportError::Unavailable` is retried on the polling cadence until
    the deadline;
  - poll `TransportError::Rejected` and `TransportError::Protocol` fail closed
    immediately with `ApprovalError::Transport`;
  - all registration transport failures, including `Unavailable`, fail closed
    immediately with `ApprovalError::Transport` and no polling;
  - malformed polling response bytes, certificate failures, revocation
    failures, revoked approver keys and decision-verification failures fail
    closed immediately; they are not retried.
- Verified outcomes: `Approved` carries the verified decision, certificate,
  accepted revocation version and `ApprovalGrantBinding`; `Denied` carries
  the verified decision, certificate and revocation version; `TimedOut`
  carries request ID, deadline and cause. Denial and timeout map to reason
  code `approval_denied`; approval has no reason code.
- A `RemoteApprovalChannel` instance holds one in-memory revocation tracker
  and should be scoped to one organization, endpoint and organization pin.
  Durable replay protection across host restarts uses `export_state` /
  `restore_state`; the restored state is signature-verified under the pin,
  and no host storage path is chosen by this crate pending M1 audit storage
  ownership.

### 2.6 Grant single-consumption boundary (`src/grant.rs`)

- `airhand_audit::GrantLedger` owns the persistent consumption and
  cancellation records (M1 audit issue #34).
- `airhand-approval` builds `ApprovalGrantBinding` from the approved request
  context (request ID, organization ID, session nonce, module, parameter
  hash, peer key hash, expiry), converts it to the audit crate consumption
  record, and provides `consume_approval_grant` / `cancel_approval_grant`.
- Outcomes: only a fresh consumption is permitted; `AlreadyConsumed`,
  `Cancelled`, `BindingMismatch` and `Expired` map to `approval_denied`.
  Cancellation arriving before consumption wins; `now == expires_at` is
  expired. The one-second confirmation window after the approval notice is
  owned by the M0-08 Pending state machine, not by this crate.

## 3. Left for later stages (not blocking M1 under this accepted decision)

1. **Production HTTP/RPC binding**: interpreting `Endpoint`, wire framing
   around CBOR payloads, HTTP/RPC status mapping, timeouts, connection reuse,
   TLS/mTLS/transport authentication, proxy behavior, retry/backoff policy
   beyond the M1 assumptions above, body-size limits and protocol versioning.
2. **Hosting and deployment**: managed or self-hosted approval server,
   request storage, administrator account authentication (including 2FA) and
   admin app approve/deny flow, display of raw parameters to the admin app
   with hash re-check, availability/operations model.
3. **Registration response format**: freezing any server response bytes
   beyond transport acceptance, including the request ID echo/status shape
   and error taxonomies.
4. **Issuer and onboarding operations**: organization key pin distribution
   through the administrator approval channel (TOFU is forbidden by PRD-3
   section 9), administrator certificate issuance/rotation, revocation-list
   publication and sync cadence, device registration protocol (approval
   code/QR, registration proof), provisioning of organization ID, host
   registration key and pinned organization key for the M1 pilot, server-side
   request-ID reuse and expired-registration rejection, durable/shared poll
   nonce storage, and per-IP registration rate limiting.
5. **Host persistence integration**: choosing the host storage location for
   exported revocation state and wiring the grant ledger path; this depends
   on M1 audit storage ownership and is intentionally not fixed here.
6. **Rename gate**: dual acceptance of `rete-*` signature domains (appendix
   E), not part of M1.
7. **Separate follow-up issue**: implementing and operating the production
   organization approval server once deployment shape and registration
   response format are decided.

## 4. Acceptance audit of issue #35

Issue text (M0-issues.md chapter 5, GitHub issue #35):

- "승인 요청 등록·폴링(2초)" — implemented and tested.
- "관리자 인증서·폐기 목록 검증" — implemented and tested.
- "승인 서명 검증(`airhand-approval-v1` 등)" — implemented and tested,
  including all five frozen domains and cross-domain rejection.
- "grant 1회 소비 판정(기록 소유는 M1 감사)" — implemented as binding and
  verdict delegation to `airhand_audit::GrantLedger`; tested including
  restart persistence.
- "전제: 조직 서버 실체(등록·폴링 상대)가 M1에서 무엇인지 착수 전에 확정한다."
  — resolved by the accepted decision A (2026-12-26, `M2-decision-record.md`
  D35; configured external endpoint through `ApprovalTransport`; production
  server deferred; registration response not frozen in M1). #35 scope is
  accepted; the production server is not built by this acceptance.

| #35 clause | Implementation (`crates/airhand-approval/src/`) | Tests (`crates/airhand-approval/tests/`) | Verdict |
|---|---|---|---|
| Registration request | `registration.rs`, `client.rs` (`register` call), `context.rs`, `params.rs` | `remote_channel.rs::registers_polls_and_accepts_signed_approval`, `wire_formats.rs::registration_payload_server_verification_cases`, `wire_formats.rs::terminal_schema_is_enforced_automatically_in_context_signing_and_server_verification`, `remote_channel.rs::nonzero_request_id_and_parameter_validation_are_enforced_before_signing` | Met |
| 2-second polling and 60-second timeout / grant expiry | `client.rs` (`DEFAULT_POLL_INTERVAL_SECS`, `DEFAULT_APPROVAL_TIMEOUT_SECS`, deadline and sleep logic) | `remote_channel.rs::polling_timeout_uses_two_second_cadence_and_sixty_second_cap`, `remote_channel.rs::grant_expiry_is_earlier_than_polling_timeout`, `remote_channel.rs::approval_arriving_at_or_after_deadline_is_discarded`, `remote_channel.rs::equal_grant_expiry_and_timeout_deadlines_report_expiry_cause`, `remote_channel.rs::invalid_config_and_expired_deadline_short_circuit_transport` | Met |
| Registration and poll failure handling | `client.rs`, `error.rs`, `transport.rs` | `remote_channel.rs::registration_and_poll_rejections_fail_closed_immediately`, `remote_channel.rs::transient_transport_unavailable_is_retried_until_decision`, `remote_channel.rs::protocol_errors_and_unavailable_registration_fail_closed`, `wire_formats.rs::client_rejects_invalid_polling_response_bytes_and_counts_no_decision` | Met |
| Administrator certificate verification | `certificate.rs` | `wire_formats.rs::admin_certificate_rules_and_signature_tampering`, `wire_formats.rs::cross_domain_signatures_are_rejected`, `remote_channel.rs::certificate_and_revocation_failures_fail_closed` | Met |
| Revocation list verification and version state | `revocation.rs`, `client.rs` | `wire_formats.rs::revocation_list_freshness_version_and_signature_rules`, `wire_formats.rs::revocation_state_export_restore_blocks_replay_after_restart`, `wire_formats.rs::non_canonical_and_malformed_wire_bytes_are_rejected`, `remote_channel.rs::revocation_version_replay_and_same_version_conflict_are_rejected`, `remote_channel.rs::revocation_version_survives_channel_restart`, `remote_channel.rs::certificate_and_revocation_failures_fail_closed` | Met |
| Decision signature binding and domains | `decision.rs`, `codec.rs`, `lib.rs` | `wire_formats.rs::approval_decision_binds_every_signed_field`, `wire_formats.rs::signed_objects_roundtrip_and_use_their_domains`, `wire_formats.rs::frozen_domains_are_distinct_and_match_prd_strings`, `wire_formats.rs::cross_domain_signatures_are_rejected`, `remote_channel.rs::approval_signature_binding_mismatch_is_rejected`, `remote_channel.rs::verifies_signed_denial_and_maps_to_approval_denied` | Met |
| Poll request authentication and replay window | `poll_auth.rs`, `crypto.rs` | `poll_auth.rs` (6 tests), `remote_channel.rs::poll_auth_replay_guard_accepts_client_polls_and_rejects_replay`, `remote_channel.rs::registers_polls_and_accepts_signed_approval` (server-side verification of every poll) | Met |
| Polling response codec | `response.rs`, `certificate.rs`, `revocation.rs`, `decision.rs` | `wire_formats.rs::signed_objects_roundtrip_and_use_their_domains`, `wire_formats.rs::non_canonical_and_malformed_wire_bytes_are_rejected`, `wire_formats.rs::client_rejects_invalid_polling_response_bytes_and_counts_no_decision`, `wire_formats.rs::admin_certificate_rules_and_signature_tampering` | Met |
| Grant single-use consumption decision | `grant.rs` | `grant_consumption.rs` (5 tests covering single use across restart, expiry boundary, cancellation precedence, binding mismatch, denied/timeout outcomes) | Met |
| Organization server entity prerequisite | `transport.rs`, `client.rs`, `lib.rs`; this document; fixture double in `tests/common/mod.rs` | `remote_channel.rs::registers_polls_and_accepts_signed_approval` (endpoint passed to every call), endpoint/config/transport failure tests above | Resolved by accepted decision A (2026-12-26, `M2-decision-record.md` D35); #35 scope accepted |

Test result after this audit (2026-12-25): `cargo test -p airhand-approval`
passes 41 tests: 1 unit test in `src/poll_auth.rs`, 5 in
`tests/grant_consumption.rs`, 6 in `tests/poll_auth.rs`, 17 in
`tests/remote_channel.rs` and 12 in `tests/wire_formats.rs`. Before the audit
the suite had 38 tests; the 3 added tests pin previously untested recorded
assumptions: invalid configuration and pre-deadline short-circuit, equal
grant-expiry/timeout cause, and poll protocol/registration-unavailable
fail-closed behavior.

### Gaps found in the audit

- No functional bug was found in the existing approval crate against the
  issue text and PRD-1 section 6 / PRD-3 sections 9 and 11.
- Three documented assumptions had no test coverage; they are now covered by
  the added tests listed above.
- Deliberately unimplemented under the accepted M1 scope decision A (tracked
  in section 3, not defects against #35):
  - production transport and server process;
  - server-side request-ID reuse / expired-registration rejection logic
    (only `TransportError::Rejected` and `verify_for_server` exist);
  - registration response bytes;
  - onboarding/issuer operations and durable server-side nonce storage;
  - host storage path for exported revocation state and grant ledger wiring.
- Normative wording issue for PRD review: PRD-1 section 6 says "서명 대상
  배열은 서명 원소를 제외한 앞 3원소다." The implementation reads that
  sentence as describing the four-element polling authentication payload,
  while the nine-element registration payload signs the first eight elements
  (see the assumption recorded in `src/lib.rs`). This should be clarified in
  a PRD erratum if the intended wording is "the elements before the
  signature" for each payload; no PRD text was changed here.

## 5. Explicit assumptions recorded by the implementation

These are already documented in `crates/airhand-approval/src/lib.rs` and are
repeated here as part of the M1 boundary:

- First poll is immediate after successful registration; subsequent polls use
  `poll_interval_secs`.
- Deadline is the earlier of grant expiry and timeout-origin + timeout; equal
  deadlines report the expiry cause.
- A response arriving at or after the deadline is discarded and maps to
  `approval_denied`.
- Poll `Unavailable` is retried on the polling cadence; registration failures
  and cryptographic/certificate failures fail closed immediately.
- Domains use the frozen pre-rename `airhand-*` strings; `rete-*` dual
  acceptance waits for the rename gate.
- The local grant ledger additionally binds module name and peer key hash
  (from the core `ApprovalRequest`), which are not part of the PRD-1
  registration payload; the other grant fields are wire-frozen request
  fields.
- Revocation-list version state is in memory unless exported/restored.
- Every polling response carries the revocation list; identical same-version
  lists are idempotent, lower versions are replay, and conflicting same-version
  lists are rejected.
- Terminal parameter schema is enforced automatically when the module name or
  extension ID identifies `terminal`.
- `RegistrationPayload::verify_for_server` compares the expected organization
  before verifying the signature.

## 6. Resolved questions (accepted 2026-12-26)

These questions were resolved by the user's acceptance of option A on
2026-12-26 (`docs/prd/M2-decision-record.md` D35), using conservative M1
defaults:

1. **M1 scope reduction: accepted.** The configured external endpoint +
   transport port + deterministic fixture double is the M1 organization
   server entity; the production server/HTTP binding moves to a separate
   follow-up issue. PRD-rest chapter 20 and appendix E were updated, and the
   #35 scope blocker is accepted in the document record (this decision record
   does not edit GitHub issue state). No hosted production server is claimed.
2. **M1 pilot endpoint configuration source: caller/pre-provisioned pilot
   config.** The host obtains `Endpoint` from the caller or a pre-provisioned
   pilot configuration; M1 adds no new UI or transport.
3. **Registration failure retry policy: current fail-closed behavior
   accepted.** Immediate fail-closed on any registration transport error
   (including `Unavailable`) is accepted for the M1 pilot.
4. **Registration response format: transport acceptance only.** M1 does not
   require registration response bytes beyond `Result<(), TransportError>`.
5. **Pilot identity provisioning: fixture/pre-provisioned identity.** M1 uses
   fixture/pre-provisioned organization ID, host registration key, seed/org
   pin and organization key; there is no live device registration or
   onboarding flow, consistent with PRD-3 section 16.
6. **PRD-1 section 6 signing-target wording: first 8 elements for registration.**
   The 9-element registration payload signs the first eight elements (all
   elements before the signature); the 4-element polling authentication
   payload signs its first three elements. The PRD-1 section 6 erratum was
   applied.
7. **Multi-organization hosts: one channel per organization.** A
   `RemoteApprovalChannel` instance is scoped to one organization
   ID/pin/endpoint; a host with multiple organizations holds one channel per
   organization.
8. **Administrator certificate/revocation operations for the pilot: fixture
   lists.** M1 pilots use fixture-provided administrator certificates and
   revocation lists only. The owner of later certificate issuance and
   revocation-list publication remains outside M1 scope and is a follow-up.
