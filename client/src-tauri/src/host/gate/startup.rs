use rete_module::decision::Decision;
use rete_module::reason::ReasonCode;

use super::super::{module_loader::ModuleLoadReport, terminal};
use super::DesktopGate;
use crate::config;

impl DesktopGate {
    /// Freeze startup load failures for this gate, including an empty result.
    pub(crate) fn bind_startup_modules(&self, report: &ModuleLoadReport) {
        self.startup_unavailable.get_or_init(|| {
            report
                .outcomes
                .iter()
                .filter(|outcome| outcome.status.temporarily_unavailable())
                .map(|outcome| outcome.module.as_str().to_owned())
                .collect()
        });
    }

    /// Apply local restrictions, runtime overrides, and the verified M1 decision.
    pub(super) fn module_decision_after_startup(&self, session_id: u64, module: &str) -> Decision {
        if module == "terminal" && terminal::supported() && !terminal::allowed() {
            return Decision::deny(ReasonCode::PolicyDenied);
        }
        if module == "display.privacy"
            && self
                .hub
                .borrow()
                .host
                .privacy_settings
                .as_ref()
                .and_then(|settings| settings.policy)
                .is_some_and(|policy| policy == config::PrivacyPolicy::Disabled)
        {
            return Decision::deny(ReasonCode::DisabledLocal);
        }
        if let Some(decision) = self.optional_runtime.decision_override(module) {
            return decision;
        }
        self.m1.module_decision(session_id, module)
    }
}
