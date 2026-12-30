//! Advisory review of expired organization policy for PRD-630.

use std::collections::BTreeMap;

use crate::decision::{AuditAvailability, Decision, is_risky};
use crate::identity::{DeviceId, OrgPin, VerifiedRegistration};
use crate::reason::ReasonCode;

use super::bundle::fixed_setting_owners;
use super::{
    BundleAction, EvaluationPhase, LocalPolicyAction, PolicyBundle, PolicyEvaluationRequest,
    PolicyStore, RevocationInput, tag_modules,
};

const REVIEW_LIFETIME_SECS: u64 = 24 * 60 * 60;

/// Current inputs supplied by a trusted local adapter for each review.
pub struct PolicyExceptionReviewContext<'a> {
    /// Current store for this registration, including pending bundles.
    pub store: &'a PolicyStore,
    /// Current verified registration. Omit it if unregistered or revoked.
    pub registration: Option<&'a VerifiedRegistration>,
    /// Local generation advanced on every successful registration.
    pub registration_generation: u64,
    /// Current pinned trust anchor.
    pub pin: &'a OrgPin,
    /// Current evaluation inputs, including trusted time and revocation state.
    pub evaluation: PolicyEvaluationRequest<'a>,
}

/// In-memory record of eligibility for review. Carries no execution authority.
pub struct PolicyExceptionReview {
    registration: VerifiedRegistration,
    registration_generation: u64,
    pin: OrgPin,
    module: String,
    peer_id: Option<DeviceId>,
    phase: EvaluationPhase,
    versions: BTreeMap<[u8; 16], u64>,
    bundles: BTreeMap<[u8; 16], PolicyBundle>,
    expires_at: u64,
    last_checked_at: u64,
    last_revocation_sync: u64,
}

impl PolicyExceptionReview {
    /// Records an explicit request after local OS administrator confirmation
    /// and successful audit recording for this request and target.
    pub fn start(
        context: &PolicyExceptionReviewContext<'_>,
        reason: &str,
        administrator_confirmed: bool,
        audit_recorded: bool,
    ) -> Option<Self> {
        if reason.trim().is_empty() || !administrator_confirmed || !audit_recorded {
            return None;
        }
        let (registration, synced_at) = eligible(context)?;
        let request = &context.evaluation;
        Some(Self {
            registration: registration.clone(),
            registration_generation: context.registration_generation,
            pin: *context.pin,
            module: request.module.to_owned(),
            peer_id: request.peer_id,
            phase: request.phase,
            versions: context.store.consumed_versions().clone(),
            bundles: context.store.stored_bundles().clone(),
            expires_at: request.now.checked_add(REVIEW_LIFETIME_SECS)?,
            last_checked_at: request.now,
            last_revocation_sync: synced_at,
        })
    }

    /// Rechecks against current trusted inputs. A failed check consumes the
    /// record. Cancel an outstanding review by dropping it.
    pub fn recheck(mut self, context: &PolicyExceptionReviewContext<'_>) -> Option<Self> {
        let request = &context.evaluation;
        if request.now < self.last_checked_at
            || request.now >= self.expires_at
            || context.registration != Some(&self.registration)
            || context.registration_generation != self.registration_generation
            || context.pin != &self.pin
            || request.module != self.module
            || request.peer_id != self.peer_id
            || request.phase != self.phase
            || context.store.consumed_versions() != &self.versions
            || context.store.stored_bundles() != &self.bundles
        {
            return None;
        }
        let (_, synced_at) = eligible(context)?;
        if synced_at < self.last_revocation_sync {
            return None;
        }
        self.last_checked_at = request.now;
        self.last_revocation_sync = synced_at;
        Some(self)
    }
}

fn eligible<'a>(
    context: &PolicyExceptionReviewContext<'a>,
) -> Option<(&'a VerifiedRegistration, u64)> {
    let request = &context.evaluation;
    let registration = context.registration?;
    let synced_at = current_revocation_sync(request.revocation, request.now)?;
    if is_risky(request.module)
        || request.audit != AuditAvailability::Available
        || request.local_policy != LocalPolicyAction::Allow
        || registration.device_id() != &request.device_id
        || registration.org_id() != context.pin.org_id()
        || !(registration.issued_at()..=registration.expires_at()).contains(&request.now)
        || request.revocation.device_revoked(&request.device_id)
        || request.revocation.issuer_revoked(context.pin.key_id())
    {
        return None;
    }

    let mut expired_deny = false;
    for bundle in context.store.stored_bundles().values() {
        let audience = bundle.audience();
        if bundle.org_id() != registration.org_id()
            || bundle.issuer() != context.pin.key_id()
            || (audience != request.device_id.as_bytes()
                && !registration
                    .groups()
                    .iter()
                    .any(|group| group.as_bytes() == audience))
            || bundle.version() != context.store.consumed_version(audience)
            || request.now <= bundle.expires()
        {
            return None;
        }

        // Admit only explicit expired denies. Leave combined restrictions
        // outside this review surface, including those hidden by a deny.
        let tag_actions = bundle.policy_tags().iter().filter_map(|(tag, action)| {
            tag_modules(tag)
                .filter(|modules| modules.contains(&request.module))
                .map(|_| action)
        });
        for action in bundle
            .module_actions()
            .get(request.module)
            .into_iter()
            .chain(tag_actions)
        {
            match action {
                BundleAction::Deny => expired_deny = true,
                BundleAction::Allow => {}
                _ => return None,
            }
        }
        if bundle
            .peer_allowlists()
            .get(request.module)
            .is_some_and(|list| !list.is_empty())
            || bundle.fixed_settings().keys().any(|key| {
                fixed_setting_owners(key)
                    .iter()
                    .any(|(owner, _)| *owner == request.module)
            })
        {
            return None;
        }
    }
    if expired_deny
        && context.store.evaluate(request).ok()?.evaluation.decision
            == (Decision::Deny {
                reason: ReasonCode::PolicyDenied,
            })
    {
        Some((registration, synced_at))
    } else {
        None
    }
}

fn current_revocation_sync(revocation: &RevocationInput, now: u64) -> Option<u64> {
    revocation
        .synced_at
        .filter(|&synced_at| synced_at <= now && !revocation.is_stale(now))
}

#[cfg(test)]
#[path = "exception_review_tests.rs"]
mod tests;
