use std::sync::Arc;

use crate::decision::{AuditAvailability, EntitlementState};
use crate::identity::DeviceId;
use crate::manifest::ModuleId;
use crate::reason::ReasonCode;

use super::super::evaluate::kill_directive_from_evaluation;
use super::super::{
    EvaluationPhase, ImmediateDenyEnforcer, LocalPolicyAction, PolicyEvaluationRequest,
    PolicyKillDirective, PolicyStore, PolicyVerdict,
};
use super::ManagedPolicyLifecycle;

/// Opaque local correlation token for one tracked module execution.
/// Adapters retain it for stop notifications. It conveys no execution authority.
#[derive(Clone, Debug)]
pub struct ManagedRunningInstance(Arc<()>);

pub(super) struct RunningModule {
    instance: ManagedRunningInstance,
    local_policy: LocalPolicyAction,
    peer_id: Option<DeviceId>,
    audit: AuditAvailability,
    entitlement: EntitlementState,
}

impl ManagedPolicyLifecycle {
    /// Tracks a reported module execution if current policy permits it.
    /// A duplicate report leaves the existing execution untouched.
    pub fn module_started(
        &mut self,
        generation: u64,
        request: &PolicyEvaluationRequest<'_>,
        enforcer: &mut impl ImmediateDenyEnforcer,
    ) -> Option<ManagedRunningInstance> {
        if !self.active(generation)
            || !self.matches(request)
            || self.running.contains_key(request.module)
        {
            return None;
        }

        // Check queued policy for a new execution without activating it for
        // modules that are already running.
        for phase in [EvaluationPhase::DuringSession, EvaluationPhase::NextSession] {
            let request = PolicyEvaluationRequest { phase, ..*request };
            if let Some(directive) = termination_if_blocked(&self.store, &request) {
                enforcer.terminate_module_subsession(&directive);
                return None;
            }
        }

        let instance = ManagedRunningInstance(Arc::new(()));
        self.running.insert(
            request.module.to_owned(),
            RunningModule {
                instance: instance.clone(),
                local_policy: request.local_policy,
                peer_id: request.peer_id,
                audit: request.audit,
                entitlement: request.entitlement,
            },
        );
        Some(instance)
    }

    /// Removes a stopped execution only when the generation, module and token match.
    pub fn module_stopped(
        &mut self,
        generation: u64,
        module: &str,
        instance: &ManagedRunningInstance,
    ) -> bool {
        if !self.active(generation) {
            return false;
        }
        let std::collections::btree_map::Entry::Occupied(entry) =
            self.running.entry(module.to_owned())
        else {
            return false;
        };
        if !Arc::ptr_eq(&entry.get().instance.0, &instance.0) {
            return false;
        }
        entry.remove();
        true
    }

    pub(super) fn recheck_running(&mut self, enforcer: &mut impl ImmediateDenyEnforcer) {
        self.running.retain(|module, running| {
            let request = PolicyEvaluationRequest {
                now: self.now,
                device_id: self.device,
                module,
                phase: EvaluationPhase::DuringSession,
                local_policy: running.local_policy,
                peer_id: running.peer_id,
                revocation: &self.revocation,
                audit: running.audit,
                entitlement: running.entitlement,
            };
            if let Some(directive) = termination_if_blocked(&self.store, &request) {
                enforcer.terminate_module_subsession(&directive);
                return false;
            }
            true
        });
    }
}

pub(super) fn peer_revoked(request: &PolicyEvaluationRequest<'_>) -> bool {
    request
        .peer_id
        .is_some_and(|peer| request.revocation.device_revoked(&peer))
}

fn termination_if_blocked(
    store: &PolicyStore,
    request: &PolicyEvaluationRequest<'_>,
) -> Option<PolicyKillDirective> {
    if peer_revoked(request) {
        return Some(termination(request.module));
    }
    if let Ok(result) = store.evaluate(request) {
        if matches!(result.verdict, PolicyVerdict::Allow { .. })
            && result.evaluation.decision.is_allow()
        {
            return None;
        }
        if let Some(directive) = kill_directive_from_evaluation(request.module, &result.evaluation)
        {
            return Some(directive);
        }
    }
    Some(termination(request.module))
}

pub(super) fn termination(module: &str) -> PolicyKillDirective {
    PolicyKillDirective {
        module: ModuleId::new(module),
        reason: ReasonCode::PolicyDenied,
        terminate_subsession: true,
        audit_required: true,
        core_session_continues: true,
    }
}
