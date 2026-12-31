use rete_module::decision::{
    DecisionError, DecisionInput, EntitlementState, Evaluation, PolicyInput, evaluate,
};
use rete_module::manifest::{ModuleId, Role};

/// Frozen catalog module that owns GH-115 (existing parent, not a new ID).
pub const VAULT_PARENT_MODULE: &str = "core.identity";

/// Inputs for the five-layer decision applied to the vault feature surface.
///
/// Layer 1 is compile inclusion, layer 2 local runtime enable (default off),
/// layer 3 policy, layer 4 product entitlement and layer 5 peer capability.
/// The existing frozen engine decides `core.identity`; only `ui.branding`
/// carries a product entitlement, so the entitlement layer passes for
/// `core.identity` regardless of token state (existing catalog rule).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VaultGate {
    /// Layer 1: the vault code is compiled into this artifact.
    pub included: bool,
    /// Layer 2: local runtime enable for the vault surface. Defaults to off.
    pub runtime_enabled: bool,
    /// Layer 3: verified policy input.
    pub policy: PolicyInput,
    /// Layer 4: product-token verdict passed through the frozen engine.
    pub entitlement: EntitlementState,
    /// Layer 5: peer supports the parent module.
    pub peer_supported: bool,
    /// Role used as the decision subject for `core.identity`.
    pub role: Role,
}

impl Default for VaultGate {
    fn default() -> Self {
        Self {
            included: true,
            runtime_enabled: false,
            policy: PolicyInput::default(),
            entitlement: EntitlementState::Valid,
            peer_supported: true,
            role: Role::Host,
        }
    }
}

impl VaultGate {
    /// Compiled local proof with runtime enable turned on.
    #[cfg(test)]
    pub fn local_proof() -> Self {
        Self {
            runtime_enabled: true,
            ..Self::default()
        }
    }

    /// Explicit compile-out state with the other layers healthy, for the
    /// layer-1 refusal proof.
    #[cfg(test)]
    pub fn compile_out() -> Self {
        Self {
            included: false,
            runtime_enabled: true,
            ..Self::default()
        }
    }

    /// Evaluates all five layers through the frozen `rete_module` engine.
    pub fn evaluate(&self) -> Result<Evaluation, DecisionError> {
        let mut input = DecisionInput::allow(ModuleId::new(VAULT_PARENT_MODULE));
        input.role = self.role;
        input.included = self.included;
        input.runtime_enabled = self.runtime_enabled;
        input.policy = self.policy.clone();
        input.entitlement = self.entitlement;
        input.peer_supported = self.peer_supported;
        evaluate(&input)
    }
}
