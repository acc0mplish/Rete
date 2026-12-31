//! Default-off credential-vault boundary for external integration (#115).
//!
//! Catalog inspection (#148): the frozen 61-module catalog has no
//! credential-vault module; `crates/rete-module/seeds/rnd-catalog.json` maps
//! GH-115 to the existing `core.identity` parent. The synthetic vault proof is
//! compiled under `#[cfg(test)]` from `lib.rs`. The explicit local 1Password
//! and Bitwarden desktop integrations are compiled only when the default-off
//! `vault-one-password` or `vault-bitwarden` feature is enabled on macOS for
//! non-agent full or controller profiles; default non-test builds contain
//! neither the synthetic proof nor the 1Password/Bitwarden modules.
//!
//! The vault boundary is local and in-memory: typed vault references, a
//! five-layer `core.identity` gate evaluated by the frozen decision engine, and
//! ephemeral credentials fetched fresh per request for an authorized consumer.
//! Under `#[cfg(test)]` the boundary is exercised with strictly synthetic
//! in-memory 1Password/Bitwarden providers: no network, CLI, subprocess, disk
//! credential read, OS typing, real token or real authentication is used, and
//! those providers are local proof fixtures, never a production fallback.
//!
//! Each integration is an authorized native adapter for an explicit
//! authorized local 1Password or Bitwarden desktop user only, compiled behind
//! the feature cfg above and covered by feature-gated tests. Raw credentials
//! never cross IPC, logs, files or remote input, and no production activation
//! or real accounts are used.
//!
//! Missing catalog/runtime integration is deliberate and recorded here:
//! there is no manifest seed, generated registry binding, profile-seed entry,
//! config key, UI surface or production audit sink for a vault module yet.
//! GH-115 remains an extension of `core.identity` until #148 says otherwise.

#![forbid(unsafe_code)]

mod audit;
mod gate;
mod provider;
mod reference;
mod secret;

#[cfg(test)]
mod tests;

macro_rules! declare_shared_op_modules {
    ($($module:ident),+ $(,)?) => {
        $(
            #[cfg(all(
                any(feature = "vault-one-password", feature = "vault-bitwarden"),
                target_os = "macos",
                not(feature = "profile-agent"),
                any(feature = "profile-full", feature = "profile-controller")
            ))]
            pub(crate) mod $module;
        )+
    };
}

declare_shared_op_modules!(
    desktop,
    desktop_policy,
    desktop_store,
    desktop_use,
    op_connect,
    op_pairing,
    op_process,
    op_reader,
    op_trust,
);

macro_rules! declare_one_password_modules {
    ($($module:ident),+ $(,)?) => {
        $(
            #[cfg(all(
                feature = "vault-one-password",
                target_os = "macos",
                not(feature = "profile-agent"),
                any(feature = "profile-full", feature = "profile-controller")
            ))]
            mod $module;
        )+
    };
}

declare_one_password_modules!(op_binding, op_provider, op_reference);

macro_rules! declare_bitwarden_modules {
    ($($module:ident),+ $(,)?) => {
        $(
            #[cfg(all(
                feature = "vault-bitwarden",
                target_os = "macos",
                not(feature = "profile-agent"),
                any(feature = "profile-full", feature = "profile-controller")
            ))]
            mod $module;
        )+
    };
}

declare_bitwarden_modules!(bw_binding, bw_provider);

#[cfg(all(
    feature = "vault-one-password",
    target_os = "macos",
    not(feature = "profile-agent"),
    any(feature = "profile-full", feature = "profile-controller"),
    test
))]
mod op_pairing_tests;

#[cfg(all(
    feature = "vault-bitwarden",
    target_os = "macos",
    not(feature = "profile-agent"),
    any(feature = "profile-full", feature = "profile-controller"),
    test
))]
mod bw_pairing_tests;

#[cfg(all(
    feature = "vault-one-password",
    target_os = "macos",
    not(feature = "profile-agent"),
    any(feature = "profile-full", feature = "profile-controller")
))]
pub use op_binding::OnePasswordBinding;
#[cfg(all(
    feature = "vault-bitwarden",
    target_os = "macos",
    not(feature = "profile-agent"),
    any(feature = "profile-full", feature = "profile-controller")
))]
pub use bw_binding::BitwardenBinding;
#[cfg(all(
    any(feature = "vault-one-password", feature = "vault-bitwarden"),
    target_os = "macos",
    not(feature = "profile-agent"),
    any(feature = "profile-full", feature = "profile-controller")
))]
pub use op_pairing::PairingError;

pub use audit::{VaultAuditOutcome, VaultAuditRecord};
pub use gate::{VAULT_PARENT_MODULE, VaultGate};
pub use provider::{CredentialProvider, FetchedCredential, ProviderFailure};
#[cfg(test)]
pub use provider::SyntheticProvider;
pub use reference::{
    Consumer, ConsumerId, IdentifierError, MAX_IDENTIFIER_BYTES, Privileges, Provider,
    VaultReference,
};
pub use secret::EphemeralCredential;

use std::collections::BTreeMap;
use std::fmt;
use std::sync::{Arc, Mutex};

use rete_module::decision::Decision;
use rete_module::reason::ReasonCode;

/// Refusal or failure at the credential-vault boundary.
///
/// Every variant is data-free apart from already-safe identifiers and closed
/// reason codes; no provider payload can enter `Debug`, `Display` or audit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VaultError {
    /// One of the five module layers denied the request.
    ModuleDenied(ReasonCode),
    /// Policy requires approval before the module may be used.
    ApprovalPending,
    /// The consumer has no matching grant with read privilege.
    PrivilegeRequired,
    /// No provider is registered for the reference, or it is unavailable.
    ProviderUnavailable(Provider),
    /// The provider refused access to the referenced credential.
    ProviderDenied(Provider),
    /// The provider cancelled the request before issuing a credential.
    ProviderCancelled(Provider),
    /// The provider does not contain the referenced credential.
    CredentialNotFound,
    /// The provider kind disagreed with the typed reference.
    ProviderMismatch,
    /// The provider returned an empty credential.
    InvalidCredential,
    /// The five-layer gate rejected its input (for example unsupported
    /// `read_only` policy for `core.identity`).
    GateInvalid,
    /// The one-use lease was already consumed or rejected.
    CredentialConsumed,
}

impl VaultError {
    /// Stable refusal code used by secret-free audit records.
    pub fn code(&self) -> &'static str {
        match self {
            VaultError::ModuleDenied(reason) => (*reason).name(),
            VaultError::ApprovalPending => "approval_pending",
            VaultError::PrivilegeRequired => "privilege_required",
            VaultError::ProviderUnavailable(_) => "provider_unavailable",
            VaultError::ProviderDenied(_) => "provider_denied",
            VaultError::ProviderCancelled(_) => "provider_cancelled",
            VaultError::CredentialNotFound => "credential_not_found",
            VaultError::ProviderMismatch => "provider_mismatch",
            VaultError::InvalidCredential => "invalid_credential",
            VaultError::GateInvalid => "gate_invalid",
            VaultError::CredentialConsumed => "credential_consumed",
        }
    }

    /// Fixed, actionable, public-safe explanation of a refusal.
    ///
    /// Every message is a closed string owned by this module. Provider
    /// payloads, raw errors, credential identifiers, account names, paths and
    /// secret bytes can never be reflected through this method.
    pub fn public_reason(&self) -> &'static str {
        match self {
            VaultError::ModuleDenied(_) => {
                "core.identity is disabled or denied for this request; enable the module for the current role or policy, then retry"
            }
            VaultError::ApprovalPending => {
                "approval is required before the credential vault may be used; ask the approver to approve, then retry"
            }
            VaultError::PrivilegeRequired => {
                "this consumer has no read grant for the reference; grant read access to the consumer, then retry"
            }
            VaultError::ProviderUnavailable(_) => {
                "the credential provider is unavailable; check that the provider is running and reachable, then retry"
            }
            VaultError::ProviderDenied(_) => {
                "the credential provider denied access; check provider permissions and re-authorize, then retry"
            }
            VaultError::ProviderCancelled(_) => {
                "the credential provider cancelled the request; retry when the provider is ready"
            }
            VaultError::CredentialNotFound => {
                "the reference is not present in the provider; verify the reference identifier, then retry"
            }
            VaultError::ProviderMismatch => {
                "the provider does not serve this reference; use the registered provider family for the reference, then retry"
            }
            VaultError::InvalidCredential => {
                "the provider returned an empty credential; re-create the credential, then retry"
            }
            VaultError::GateInvalid => {
                "the module gate rejected its input; check the core.identity policy configuration, then retry"
            }
            VaultError::CredentialConsumed => {
                "the one-use credential lease was already consumed or rejected; request a fresh credential"
            }
        }
    }
}

impl fmt::Display for VaultError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            VaultError::ModuleDenied(reason) => {
                write!(f, "credential vault denied by module gate: {}", reason.name())
            }
            VaultError::ApprovalPending => {
                f.write_str("credential vault approval is pending")
            }
            VaultError::PrivilegeRequired => {
                f.write_str("credential vault privilege required")
            }
            VaultError::ProviderUnavailable(provider) => {
                write!(
                    f,
                    "credential vault provider unavailable: {}; check that the provider is running and reachable, then retry",
                    provider.as_str()
                )
            }
            VaultError::ProviderDenied(provider) => {
                write!(
                    f,
                    "credential vault provider denied access: {}; check provider permissions and re-authorize, then retry",
                    provider.as_str()
                )
            }
            VaultError::ProviderCancelled(provider) => {
                write!(
                    f,
                    "credential vault provider cancelled the request: {}; retry when the provider is ready",
                    provider.as_str()
                )
            }
            VaultError::CredentialNotFound => {
                f.write_str("credential vault reference not found")
            }
            VaultError::ProviderMismatch => {
                f.write_str("credential vault provider mismatch")
            }
            VaultError::InvalidCredential => {
                f.write_str("credential vault provider returned no credential")
            }
            VaultError::GateInvalid => {
                f.write_str("credential vault module gate rejected the input")
            }
            VaultError::CredentialConsumed => {
                f.write_str("credential vault lease was already consumed")
            }
        }
    }
}

impl std::error::Error for VaultError {}

struct Grant {
    id: u64,
    reference: VaultReference,
    privileges: Privileges,
}

/// Shared authorization state consulted at request and consumption time.
///
/// A lease captures the grant identifier and gate epoch that authorized it;
/// revoking, regranting, replacing a provider of the same kind or replacing
/// the gate invalidates stale leases. Leases hold only a weak reference, so
/// the authorization state never outlives its owning vault.
pub(super) struct Authority {
    gate: VaultGate,
    gate_epoch: u64,
    next_grant_id: u64,
    grants: BTreeMap<ConsumerId, Vec<Grant>>,
}

impl Authority {
    fn evaluate_gate(&self) -> Result<(), VaultError> {
        match self
            .gate
            .evaluate()
            .map_err(|_| VaultError::GateInvalid)?
            .decision
        {
            Decision::Allow { .. } => Ok(()),
            Decision::Deny { reason } => Err(VaultError::ModuleDenied(reason)),
            Decision::Pending { .. } => Err(VaultError::ApprovalPending),
        }
    }

    fn grant_id(
        &self,
        consumer: &ConsumerId,
        reference: &VaultReference,
    ) -> Result<u64, VaultError> {
        self.grants
            .get(consumer)
            .and_then(|grants| {
                grants
                    .iter()
                    .find(|grant| {
                        &grant.reference == reference
                            && grant.privileges.contains(Privileges::READ)
                    })
                    .map(|grant| grant.id)
            })
            .ok_or(VaultError::PrivilegeRequired)
    }

    /// Validates a one-use lease against current gate and grant state.
    pub(super) fn authorize_consumption(
        &self,
        consumer: &ConsumerId,
        reference: &VaultReference,
        grant_id: u64,
        gate_epoch: u64,
    ) -> Result<(), VaultError> {
        self.evaluate_gate()?;
        if gate_epoch != self.gate_epoch {
            return Err(VaultError::GateInvalid);
        }
        let valid = self.grants.get(consumer).is_some_and(|grants| {
            grants.iter().any(|grant| {
                grant.id == grant_id
                    && &grant.reference == reference
                    && grant.privileges.contains(Privileges::READ)
            })
        });
        if !valid {
            return Err(VaultError::PrivilegeRequired);
        }
        Ok(())
    }

    /// Revokes every grant for references served by `provider`.
    fn revoke_provider(&mut self, provider: Provider) {
        self.grants.retain(|_, grants| {
            grants.retain(|grant| grant.reference.provider() != provider);
            !grants.is_empty()
        });
    }
}

/// Local credential-vault boundary.
///
/// Providers never store credential bytes between requests. Each authorized
/// request fetches a fresh value and returns a one-use ephemeral lease that
/// zeroizes on consumption, rejection or drop. Tests use strictly synthetic
/// in-memory providers; the optional `vault-one-password` or
/// `vault-bitwarden` build adds the authorized native 1Password or Bitwarden
/// desktop adapter for an explicit authorized local desktop user, never
/// sending raw credentials over IPC, logs, files or remote input. Refusals are explicit and never substitute a
/// previous or built-in plaintext value.
pub struct Vault {
    authority: Arc<Mutex<Authority>>,
    providers: BTreeMap<Provider, Box<dyn CredentialProvider>>,
    audit: Vec<VaultAuditRecord>,
}

impl Vault {
    /// Creates a vault with the supplied five-layer gate and no providers or
    /// grants. A default gate is runtime-disabled.
    pub fn new(gate: VaultGate) -> Self {
        Self {
            authority: Arc::new(Mutex::new(Authority {
                gate,
                gate_epoch: 0,
                next_grant_id: 1,
                grants: BTreeMap::new(),
            })),
            providers: BTreeMap::new(),
            audit: Vec::new(),
        }
    }

    /// Registers a credential provider for its declared provider kind.
    ///
    /// This accepts a synthetic in-memory provider in tests or the optional
    /// authorized native 1Password or Bitwarden desktop adapter when its
    /// feature cfg is enabled. Registering a second provider of the same kind replaces the first and
    /// revokes the existing grants for that kind before switching, so leases
    /// issued by the replaced provider become stale and a fresh grant is
    /// required. Grants for other provider kinds are left untouched.
    pub fn register_provider(&mut self, provider: Box<dyn CredentialProvider>) {
        let kind = provider.provider();
        if let Ok(mut authority) = self.authority.lock() {
            authority.revoke_provider(kind);
        }
        self.providers.insert(kind, provider);
    }

    /// Grants a consumer read access to one typed reference.
    ///
    /// Each grant receives a fresh identifier, so any earlier lease for the
    /// same consumer and reference becomes stale.
    pub fn grant(
        &mut self,
        consumer: &Consumer,
        reference: VaultReference,
        privileges: Privileges,
    ) {
        let Ok(mut authority) = self.authority.lock() else {
            return;
        };
        let id = authority.next_grant_id;
        authority.next_grant_id = id.saturating_add(1);
        let entries = authority.grants.entry(consumer.id().clone()).or_default();
        if let Some(existing) = entries
            .iter_mut()
            .find(|grant| grant.reference == reference)
        {
            existing.id = id;
            existing.privileges = privileges;
        } else {
            entries.push(Grant {
                id,
                reference,
                privileges,
            });
        }
    }

    /// Revokes a consumer's grant for one typed reference.
    pub fn revoke(&mut self, consumer: &Consumer, reference: &VaultReference) {
        let Ok(mut authority) = self.authority.lock() else {
            return;
        };
        let empty = if let Some(entries) = authority.grants.get_mut(consumer.id()) {
            entries.retain(|grant| &grant.reference != reference);
            entries.is_empty()
        } else {
            false
        };
        if empty {
            authority.grants.remove(consumer.id());
        }
    }

    /// Replaces the five-layer gate. Existing leases become stale and fail
    /// closed on consumption.
    pub fn set_gate(&mut self, gate: VaultGate) {
        if let Ok(mut authority) = self.authority.lock() {
            authority.gate = gate;
            authority.gate_epoch = authority.gate_epoch.saturating_add(1);
        }
    }

    /// Secret-free audit trail for all requests made through this vault.
    pub fn audit(&self) -> &[VaultAuditRecord] {
        &self.audit
    }

    /// Fetches a fresh ephemeral credential for an authorized consumer.
    ///
    /// The five-layer gate is checked first, then the consumer's read grant,
    /// then provider availability. A refusal never falls back to plaintext.
    pub fn request(
        &mut self,
        consumer: &Consumer,
        reference: &VaultReference,
    ) -> Result<EphemeralCredential, VaultError> {
        let outcome = self.try_request(consumer, reference);
        let audit_outcome = match &outcome {
            Ok(credential) => VaultAuditOutcome::Granted {
                generation: credential.generation(),
            },
            Err(error) => VaultAuditOutcome::Refused {
                reason: error.code(),
            },
        };
        self.audit.push(VaultAuditRecord {
            provider: reference.provider(),
            reference: reference.clone(),
            consumer: consumer.id().clone(),
            outcome: audit_outcome,
        });
        outcome
    }

    fn try_request(
        &mut self,
        consumer: &Consumer,
        reference: &VaultReference,
    ) -> Result<EphemeralCredential, VaultError> {
        let (grant_id, gate_epoch) = {
            let authority = self
                .authority
                .lock()
                .map_err(|_| VaultError::GateInvalid)?;
            authority.evaluate_gate()?;
            let grant_id = authority.grant_id(consumer.id(), reference)?;
            (grant_id, authority.gate_epoch)
        };

        let provider = self
            .providers
            .get_mut(&reference.provider())
            .ok_or(VaultError::ProviderUnavailable(reference.provider()))?;
        let fetched = provider.fetch(reference).map_err(|failure| match failure {
            ProviderFailure::Unavailable => {
                VaultError::ProviderUnavailable(reference.provider())
            }
            ProviderFailure::Denied => VaultError::ProviderDenied(reference.provider()),
            ProviderFailure::Cancelled => VaultError::ProviderCancelled(reference.provider()),
            ProviderFailure::WrongProvider => VaultError::ProviderMismatch,
            ProviderFailure::NotFound => VaultError::CredentialNotFound,
            ProviderFailure::EmptyCredential => VaultError::InvalidCredential,
        })?;
        if fetched.bytes.is_empty() {
            return Err(VaultError::InvalidCredential);
        }
        Ok(EphemeralCredential::new(
            reference.provider(),
            reference.clone(),
            fetched.generation,
            consumer.id().clone(),
            grant_id,
            gate_epoch,
            Arc::downgrade(&self.authority),
            fetched.bytes,
        ))
    }
}
