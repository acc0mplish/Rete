//! M1 policy bundle verification, deny application and stale retention.
//!
//! This module implements the frozen M1 bundle semantics (PRD-3 형식 동결표,
//! E-05) and the E-06 fixture corpus format as pure code:
//!
//! * `bundle`: canonical CBOR 14-element bundle codec and integrity rules;
//! * `verify`: Ed25519 `rete-policy-v1` signing input, organization pin,
//!   issuer hash, audience/device/group matching, per-audience version
//!   monotonic, future-issued tolerance, expiry and revocation checks;
//! * `evaluate`: E-05 composition execution rules for the M1 fixture
//!   surface, TTL/stale retention, revocation/stale conflict resolution and
//!   the immediate deny/kill directive port;
//! * `store`: per-device consumed versions, last verified bundles and
//!   immediate enforcement integration;
//! * `fixture`: E-06 key-injection and bundle-corpus loader/runner.
//!
//! Cryptography and IO stay behind [`crate::identity::IdentityCrypto`] and
//! [`fixture::FixtureKeyDerivation`]; the dependency allowlist remains empty.
//! Remote approval, break-glass, revocation distribution and the broader M3
//! composition surface are out of scope.

mod bundle;
pub(crate) mod cbor;
mod evaluate;
mod exception_review;
mod fixture;
mod managed_lifecycle;
mod store;
mod verify;

pub use bundle::{
    ApplyPhase, BundleAction, BundleError, FUTURE_ISSUED_TOLERANCE_SECS, FixedSetting,
    MAX_BUNDLE_MODULES, MAX_BUNDLE_STRING_BYTES, MAX_BUNDLE_TAGS, MAX_FIXED_SETTINGS,
    POLICY_SIGNATURE_DOMAIN, POLICY_TAG_MODULES, POLICY_TTL_RETENTION_SECS, PolicyBundle,
    REVOCATION_MAX_STALE_SECS, known_policy_tags, tag_modules,
};
pub use evaluate::{
    EvaluationPhase, ImmediateDenyEnforcer, LocalPolicyAction, PolicyError,
    PolicyEvaluationRequest, PolicyKillDirective, PolicyModuleEvaluation, PolicyVerdict,
    bundle_read_only_kind,
};
pub use exception_review::{PolicyExceptionReview, PolicyExceptionReviewContext};
pub use fixture::{
    BundleCase, FIXTURE_INFO_DEVICE, FIXTURE_INFO_ORG, FIXTURE_INFO_SERVER, FixtureCaseResult,
    FixtureError, FixtureKeyDerivation, KeyMaterial, PolicyFixtureCrypto, fixture_issuer,
    load_key_material, parse_bundle_corpus, run_bundle_cases, run_bundle_corpus, sign_bundle,
};
pub use managed_lifecycle::{
    ManagedPolicyLifecycle, ManagedPolicySnapshot, ManagedRunningInstance,
};
pub use store::{
    PolicyEnforcementRequest, PolicyStore, ReceiveOutcome, enforce_directives, running_module_ids,
};
pub use verify::{
    BundleFreshness, PolicyRejection, PolicyVerifyContext, RevocationInput, VerifiedPolicyBundle,
    verify_policy_bundle,
};
