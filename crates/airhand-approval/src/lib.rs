//! M1 remote approval channel (PRD-1 section 6, PRD-3 sections 9 and 11).
//!
//! The channel covers the host-side half of remote approval:
//!
//! * registration of an approval request with the organization endpoint,
//!   signed by the host device registration key (`airhand-approval-register-v1`);
//! * a 2-second polling loop with a 60-second approval timeout, taking the
//!   earlier of the grant expiry and the timeout cap;
//! * administrator certificate verification (`airhand-admin-cert-v1`) under
//!   the pinned organization key;
//! * admin-key revocation list verification (`airhand-revocation-v1`) with
//!   canonical sorted key IDs, monotonic versions, future-issued rejection and
//!   the 72-hour stale limit;
//! * decision signature verification (`airhand-approval-v1`) binding the
//!   decision, approver key ID, organization, request ID, host key hash,
//!   session nonce, module extension ID, parameter hash and expiry;
//! * polling request authentication (`airhand-approval-poll-v1`) with a
//!   60-second nonce replay window and a 30-second clock tolerance;
//! * single-use grant consumption decisions. Storage is owned by the M1 audit
//!   crate ([`airhand_audit::GrantLedger`]); this crate only computes the
//!   consumption binding and consults the ledger.
//!
//! # Assumption and blocker: organization server
//!
//! PRD-rest-categories.md chapter 20 leaves the organization server entity for
//! remote approval registration and polling undecided before M1. This crate
//! therefore does not implement or embed a production server. Instead it
//! defines the pluggable [`ApprovalTransport`] boundary and a configurable
//! [`Endpoint`] in [`RemoteApprovalConfig`]. The concrete HTTP/RPC binding,
//! server hosting, registration response bytes and deployment configuration
//! remain blocked on that product decision.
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
//! * Domain strings use the pre-rename `airhand-*` forms frozen by PRD-1
//!   section 6. Dual acceptance of `rete-*` domains belongs to the rename gate
//!   (PRD-rest-categories.md appendix E) and is not enabled here.
//! * The local grant ledger binds the peer key hash and module name from the
//!   core `ApprovalRequest`; those two local fields are not part of the
//!   PRD-1 registration payload.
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
//!
//! The pure decision core `airhand-module` keeps its empty dependency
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
pub const APPROVAL_SIGNATURE_DOMAIN: &str = "airhand-approval-v1";
/// Signature domain for polling authentication payloads.
pub const APPROVAL_POLL_SIGNATURE_DOMAIN: &str = "airhand-approval-poll-v1";
/// Signature domain for approval registration payloads.
pub const APPROVAL_REGISTER_SIGNATURE_DOMAIN: &str = "airhand-approval-register-v1";
/// Signature domain for administrator certificates.
pub const ADMIN_CERT_SIGNATURE_DOMAIN: &str = "airhand-admin-cert-v1";
/// Signature domain for the approver-key revocation list.
pub const REVOCATION_SIGNATURE_DOMAIN: &str = "airhand-revocation-v1";

pub use airhand_audit::{
    AuditError, CancelVerdict, GrantConsumption, GrantLedger, GrantStatus, GrantVerdict,
};
pub use airhand_module::pending::RequestId;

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
