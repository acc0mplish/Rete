//! M1 remote approval channel (PRD-1 section 6, PRD-3 sections 9 and 11).
//!
//! The channel covers the host-side half of remote approval:
//!
//! * registration of an approval request with the organization endpoint,
//!   signed by the host device registration key (`rete-approval-register-v1`);
//! * a 2-second polling loop with a 60-second approval timeout, taking the
//!   earlier of the grant expiry and the timeout cap;
//! * administrator certificate verification (`rete-admin-cert-v1`) under
//!   the pinned organization key;
//! * admin-key revocation list verification (`rete-revocation-v1`) with
//!   canonical sorted key IDs, monotonic versions, future-issued rejection and
//!   the 72-hour stale limit;
//! * decision signature verification (`rete-approval-v1`) binding the
//!   decision, approver key ID, organization, request ID, host key hash,
//!   session nonce, module extension ID, parameter hash and expiry;
//! * polling request authentication (`rete-approval-poll-v1`) with a
//!   60-second nonce replay window and a 30-second clock tolerance;
//! * single-use grant consumption decisions. Storage is owned by the M1 audit
//!   crate ([`rete_audit::GrantLedger`]); this crate only computes the
//!   consumption binding and consults the ledger.
//!
//! # Organization server scope (M1)
//!
//! PRD-rest-categories.md chapter 20 still leaves the organization server
//! entity for remote approval registration and polling open in normative text.
//! The M1 decision proposal is recorded in
//! `docs/prd/M1-approval-org-server-decision.md`: the M1 organization server
//! entity is the configured external approval endpoint accessed through the
//! [`ApprovalTransport`] port, with a deterministic fixture transport for M1
//! verification. This crate therefore does not implement or embed a production
//! server. Instead it defines the pluggable [`ApprovalTransport`] boundary and
//! a configurable [`Endpoint`] in [`RemoteApprovalConfig`]. The concrete
//! HTTP/RPC binding, server hosting, registration response bytes and
//! deployment configuration remain for later stages.
//!
//! Because PRD-1 section 6 freezes the registration payload, poll request
//! authentication payload and polling response but not a registration response,
//! [`ApprovalTransport::register`] returns only a transport-level acceptance or
//! rejection. Polling responses are the frozen canonical CBOR
//! `[decision signature or null, admin certificate, revocation list]`.
//!
//! # Protocol assumptions recorded during implementation
//!
//! * The first poll is sent immediately after a successful registration; the
//!   following polls are spaced by `poll_interval_secs` (default 2 seconds).
//! * The polling deadline is the earlier of the grant expiry and
//!   `timeout_origin + timeout_secs` (default 60 seconds). When they are equal
//!   the expiry cause is reported.
//! * A response arriving at or after the deadline is discarded and produces
//!   [`RemoteApprovalOutcome::TimedOut`] with reason `approval_denied`.
//! * Polling transport failures are retried on the polling cadence until the
//!   deadline. Registration failures and cryptographic or certificate failures
//!   fail closed immediately.
//! * New signatures use the `rete-*` domains from PRD-1 section 6 (renamed at
//!   the M2 gate). Verification dual-accepts the legacy `airhand-*` domains
//!   for one major compatibility window (PRD-rest-categories.md appendix E).
//! * The local grant ledger binds organization, session nonce, module,
//!   parameters, peer key hash and expiry. The peer key hash and module name
//!   come from the core `ApprovalRequest` and are not part of the PRD-1
//!   registration payload; the other fields are the wire-frozen request fields.
//! * The channel keeps the monotonic revocation-list version in memory. Hosts
//!   that need replay protection across restarts must persist
//!   [`RemoteApprovalChannel::export_state`] and restore it with
//!   [`RemoteApprovalChannel::restore_state`].
//! * Registration signing input covers the first eight elements (signature
//!   excluded) under the common "exclude the signature and rewrite the array
//!   header to the element count" rule. The PRD-1 sentence "the signing target
//!   array is the first 3 elements" is read as describing the four-element
//!   polling authentication payload, not the nine-element registration
//!   payload.
//! * Every polling response carries the revocation list, so the identical
//!   same-version list is accepted idempotently; a lower version is rejected
//!   as replay and a same-version list with different contents is rejected as
//!   a conflict.
//! * Requests whose module name is `terminal` or whose `extension_id` is the
//!   frozen terminal ID automatically enforce the terminal parameter schema
//!   during context construction/validation, signing, server registration
//!   verification and decision verification.
//! * `RegistrationPayload::verify_for_server` requires the expected
//!   organization ID and compares it before signature verification.
//!
//! The pure decision core `rete-module` keeps its empty dependency
//! allowlist; this crate is a separate workspace member for IO and
//! cryptography.

#![forbid(unsafe_code)]
#![warn(missing_docs)]

mod certificate;
mod client;
mod codec;
mod context;
mod crypto;
mod decision;
mod error;
mod grant;
mod params;
mod poll_auth;
mod registration;
mod response;
mod revocation;
mod transport;

/// Signature domain for approval decisions (PRD-1 section 6).
pub const APPROVAL_SIGNATURE_DOMAIN: &str = "rete-approval-v1";
/// Legacy pre-rename approval decision domain, still accepted for one major.
pub const LEGACY_APPROVAL_SIGNATURE_DOMAIN: &str = "airhand-approval-v1";
/// Signature domain for polling authentication payloads.
pub const APPROVAL_POLL_SIGNATURE_DOMAIN: &str = "rete-approval-poll-v1";
/// Legacy pre-rename polling authentication domain, still accepted for one major.
pub const LEGACY_APPROVAL_POLL_SIGNATURE_DOMAIN: &str = "airhand-approval-poll-v1";
/// Signature domain for approval registration payloads.
pub const APPROVAL_REGISTER_SIGNATURE_DOMAIN: &str = "rete-approval-register-v1";
/// Legacy pre-rename registration domain, still accepted for one major.
pub const LEGACY_APPROVAL_REGISTER_SIGNATURE_DOMAIN: &str = "airhand-approval-register-v1";
/// Signature domain for administrator certificates.
pub const ADMIN_CERT_SIGNATURE_DOMAIN: &str = "rete-admin-cert-v1";
/// Legacy pre-rename administrator certificate domain, still accepted for one major.
pub const LEGACY_ADMIN_CERT_SIGNATURE_DOMAIN: &str = "airhand-admin-cert-v1";
/// Signature domain for the approver-key revocation list.
pub const REVOCATION_SIGNATURE_DOMAIN: &str = "rete-revocation-v1";
/// Legacy pre-rename revocation-list domain, still accepted for one major.
pub const LEGACY_REVOCATION_SIGNATURE_DOMAIN: &str = "airhand-revocation-v1";

pub use rete_audit::{
    AuditError, CancelVerdict, GrantConsumption, GrantLedger, GrantStatus, GrantVerdict,
};
pub use rete_module::pending::RequestId;

pub use certificate::{AdminCertificate, VerifiedAdminCertificate};
pub use client::{
    Clock, DEFAULT_APPROVAL_TIMEOUT_SECS, DEFAULT_POLL_INTERVAL_SECS, RemoteApprovalChannel,
    RemoteApprovalConfig, RemoteApprovalOutcome, Sleeper, SystemClock, ThreadSleeper, TimeoutCause,
};
pub use context::ApprovalContext;
pub use crypto::{DeviceKeySigner, Ed25519Crypto, Ed25519Signer, PollNonceSource};
pub use decision::{ApprovalDecisionSignature, DecisionValue, VerifiedApproval};
pub use error::{ApprovalError, ParamsError, SignerError, TransportError};
pub use grant::{
    ApprovalGrantBinding, ApprovalGrantOutcome, cancel_approval_grant, consume_approval_grant,
};
pub use params::{
    MAX_PARAMS_BYTES, MAX_PARAMS_DEPTH, compute_params_hash, validate_params, validate_params_hash,
    validate_terminal_params,
};
pub use poll_auth::{PollAuthExpectation, PollAuthPayload, PollReplayGuard, VerifiedPollAuth};
pub use registration::RegistrationPayload;
pub use response::PollingResponse;
pub use revocation::{
    AdminRevocationList, REVOCATION_MAX_STALE_SECS, RevocationTracker, VerifiedAdminRevocationList,
};
pub use transport::{ApprovalTransport, Endpoint};
