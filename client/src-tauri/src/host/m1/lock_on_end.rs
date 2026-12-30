use rete_module::identity::DeviceId;
use rete_module::policy::{EvaluationPhase, PolicyEvaluationRequest, PolicyStore};

use super::{HostM1, PolicyEvaluationContext, Timestamp};
use crate::status::LockOnEndRule;

const KEY: &str = "lock_on_end";
const MODULE: &str = "core.host";

impl PolicyEvaluationContext {
    pub(super) fn next_session_request<'a>(
        &'a self,
        module: &'a str,
        stale_at: Timestamp,
        peer_id: Option<DeviceId>,
    ) -> PolicyEvaluationRequest<'a> {
        PolicyEvaluationRequest {
            now: self.at.max(stale_at),
            device_id: self.device_id,
            module,
            phase: EvaluationPhase::NextSession,
            local_policy: self.local_policy,
            peer_id,
            revocation: &self.revocation,
            audit: self.audit,
            entitlement: self.entitlement,
        }
    }
}

pub(super) fn source_count(policy: &PolicyStore) -> usize {
    policy
        .stored_bundles()
        .values()
        .filter(|bundle| bundle.fixed_settings().contains_key(KEY))
        .count()
}

pub(super) fn project(host: &HostM1) -> Option<LockOnEndRule> {
    let Ok(state) = host.state.lock() else {
        return Some(LockOnEndRule::Unavailable);
    };
    if state.lock_on_end_revoked {
        return Some(LockOnEndRule::Unavailable);
    }
    let context = state.evaluation.as_ref()?;
    let request =
        context.next_session_request(MODULE, state.effective_stale(None).at, context.peer_id);
    let Ok(evaluated) = state.policy.evaluate(&request) else {
        return Some(LockOnEndRule::Unavailable);
    };
    if evaluated.fixed_setting_conflicted(KEY) {
        return Some(LockOnEndRule::Conflict);
    }
    let value = evaluated.applied_fixed_settings.get(KEY)?;
    let on = match value.as_str() {
        "true" => true,
        "false" => false,
        _ => return Some(LockOnEndRule::Unavailable),
    };
    let Some(reason) = evaluated
        .fixed_setting_reason(KEY)
        .filter(|reason| valid_reason(reason))
    else {
        return Some(LockOnEndRule::Unavailable);
    };
    Some(LockOnEndRule::Fixed {
        on,
        reason: reason.to_owned(),
    })
}

fn valid_reason(reason: &str) -> bool {
    !reason.trim().is_empty()
        && reason.chars().take(161).count() <= 160
        && !reason.chars().any(|character| {
            character.is_control()
                || matches!(
                    character,
                    '\u{061c}' | '\u{200e}'..='\u{200f}' | '\u{2028}'..='\u{202e}'
                        | '\u{2066}'..='\u{206f}'
                )
        })
}

#[cfg(test)]
#[path = "lock_on_end_tests.rs"]
mod tests;
