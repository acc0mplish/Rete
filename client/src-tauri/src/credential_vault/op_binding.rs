use std::fmt;

use serde::de::{self, Deserializer};
use serde::ser::{self, SerializeStruct, Serializer};
use serde::{Deserialize, Serialize};

use super::op_provider::OnePasswordProvider;
use super::op_reference::parse;
use super::reference::{Consumer, IdentifierError, VaultReference};
use super::{Vault, VaultError};

const RECORD_VERSION: u64 = 1;
const RECORD_ERROR: &str = "invalid 1Password binding record";

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct BindingRecord {
    version: u64,
    vault_id: String,
    item_id: String,
}

/// Reference-only binding to one 1Password desktop credential.
///
/// The binding stores only a validated, non-secret vault reference. It never
/// holds credential bytes, never contacts 1Password by itself, never modifies
/// the five-layer gate and never grants privileges to any consumer. A caller
/// must explicitly grant read access to a consumer before [`use_once`] can
/// succeed.
///
/// [`use_once`]: OnePasswordBinding::use_once
pub struct OnePasswordBinding {
    reference: VaultReference,
}

impl OnePasswordBinding {
    /// Validates the opaque vault and item identifiers into a typed reference.
    ///
    /// Malformed identifiers are rejected without echoing raw input.
    pub fn new(vault_id: &str, item_id: &str) -> Result<Self, IdentifierError> {
        Ok(Self {
            reference: parse(vault_id, item_id)?,
        })
    }

    /// Typed 1Password reference carried by this binding.
    pub fn reference(&self) -> &VaultReference {
        &self.reference
    }

    /// Registers the default 1Password provider on the vault.
    ///
    /// Registration alone changes no gate state and creates no grants; the
    /// caller remains responsible for granting read access explicitly.
    pub fn install(&self, vault: &mut Vault) {
        vault.register_provider(Box::new(OnePasswordProvider::default()));
    }

    /// Requests one fresh ephemeral credential and hands it to `accept` once.
    ///
    /// The vault's five-layer gate and the consumer's explicit grant are
    /// checked by `Vault::request`; the returned lease is then consumed
    /// through `EphemeralCredential::use_with`. The binding never self-grants
    /// and never modifies the gate. The secret bytes are passed only to the
    /// bounded callback and zeroized afterwards.
    pub fn use_once(
        &self,
        vault: &mut Vault,
        consumer: &Consumer,
        accept: impl FnOnce(&[u8]) -> bool,
    ) -> Result<bool, VaultError> {
        let mut lease = vault.request(consumer, &self.reference)?;
        lease.use_with(consumer, accept)
    }
}

impl Serialize for OnePasswordBinding {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let (vault_id, item_id) = self
            .reference
            .id()
            .split_once('.')
            .ok_or_else(|| ser::Error::custom(RECORD_ERROR))?;
        let mut record = serializer.serialize_struct("OnePasswordBinding", 3)?;
        record.serialize_field("version", &RECORD_VERSION)?;
        record.serialize_field("vaultId", vault_id)?;
        record.serialize_field("itemId", item_id)?;
        record.end()
    }
}

impl<'de> Deserialize<'de> for OnePasswordBinding {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let record = BindingRecord::deserialize(deserializer)
            .map_err(|_| <D::Error as de::Error>::custom(RECORD_ERROR))?;
        if record.version != RECORD_VERSION {
            return Err(<D::Error as de::Error>::custom(RECORD_ERROR));
        }
        OnePasswordBinding::new(&record.vault_id, &record.item_id)
            .map_err(|_| <D::Error as de::Error>::custom(RECORD_ERROR))
    }
}

impl fmt::Debug for OnePasswordBinding {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OnePasswordBinding")
            .field("provider", &self.reference.provider())
            .field("reference", &"[redacted]")
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::OnePasswordBinding;
    use crate::credential_vault::{
        Consumer, Privileges, Provider, SyntheticProvider, Vault, VaultError, VaultGate,
    };
    use rete_module::reason::ReasonCode;

    fn consumer(id: &str) -> Consumer {
        Consumer::new(id).expect("valid consumer id")
    }

    fn vault_id() -> String {
        "a".repeat(26)
    }

    fn item_id() -> String {
        "b".repeat(26)
    }

    fn assert_reference_and_redaction(binding: &OnePasswordBinding) {
        let vault_id = vault_id();
        let item_id = item_id();
        assert_eq!(binding.reference().provider(), Provider::OnePassword);
        assert_eq!(binding.reference().id(), format!("{vault_id}.{item_id}"));
        let debug = format!("{binding:?}");
        assert!(!debug.contains(&vault_id));
        assert!(!debug.contains(&item_id));
        assert!(!debug.contains(&format!("{vault_id}.{item_id}")));
        assert!(debug.contains("redacted"));
    }

    #[test]
    fn deny_without_grant_and_binding_never_self_grants() {
        let binding = OnePasswordBinding::new(&vault_id(), &item_id()).expect("valid binding");
        assert_reference_and_redaction(&binding);

        let mut vault = Vault::new(VaultGate::local_proof());
        binding.install(&mut vault);
        let authorized = consumer("consumer-ungranted");
        let mut called = false;
        let result = binding.use_once(&mut vault, &authorized, |_| {
            called = true;
            true
        });
        assert_eq!(result, Err(VaultError::PrivilegeRequired));
        assert!(!called);

        // A second attempt still denies: the failed use did not create a grant.
        let result = binding.use_once(&mut vault, &authorized, |_| true);
        assert_eq!(result, Err(VaultError::PrivilegeRequired));
        assert_eq!(vault.audit().len(), 2);
    }

    #[test]
    fn disabled_gate_denies_before_any_provider_or_grant() {
        let binding = OnePasswordBinding::new(&vault_id(), &item_id()).expect("valid binding");
        assert_reference_and_redaction(&binding);
        let mut vault = Vault::new(VaultGate::default());
        let authorized = consumer("consumer-disabled");
        let mut called = false;
        let result = binding.use_once(&mut vault, &authorized, |_| {
            called = true;
            true
        });
        assert_eq!(
            result,
            Err(VaultError::ModuleDenied(ReasonCode::DisabledLocal))
        );
        assert!(!called);
    }

    #[test]
    fn synthetic_provider_succeeds_and_rotates_without_install() {
        let binding = OnePasswordBinding::new(&vault_id(), &item_id()).expect("valid binding");
        assert_reference_and_redaction(&binding);
        let synthetic = SyntheticProvider::one_password([binding.reference().clone()]);
        let authorized = consumer("consumer-granted");
        let stranger = consumer("consumer-stranger");
        let mut vault = Vault::new(VaultGate::local_proof());
        vault.register_provider(Box::new(synthetic.clone()));
        vault.grant(&authorized, binding.reference().clone(), Privileges::READ);

        assert_eq!(
            binding.use_once(&mut vault, &stranger, |_| true),
            Err(VaultError::PrivilegeRequired)
        );
        assert_eq!(synthetic.rotations(), 0);

        for generation in 1..=2u64 {
            let mut seen = Vec::new();
            let accepted = binding
                .use_once(&mut vault, &authorized, |bytes| {
                    seen.extend_from_slice(bytes);
                    true
                })
                .expect("granted use succeeds");
            assert!(accepted);
            let expected = crate::credential_vault::provider::synthetic_secret(
                Provider::OnePassword,
                binding.reference(),
                generation,
            );
            assert_eq!(seen.as_slice(), expected.as_slice());
        }
        assert_eq!(synthetic.rotations(), 2);

        let rejected = binding
            .use_once(&mut vault, &authorized, |_| false)
            .expect("granted use executes callback");
        assert!(!rejected);
        assert_eq!(synthetic.rotations(), 3);
    }

    #[test]
    fn binding_record_round_trips_reference_only() {
        let binding = OnePasswordBinding::new(&vault_id(), &item_id()).unwrap();
        let encoded = serde_json::to_string(&binding).unwrap();
        assert_eq!(
            encoded,
            format!(
                r#"{{"version":1,"vaultId":"{}","itemId":"{}"}}"#,
                vault_id(),
                item_id()
            )
        );
        let decoded: OnePasswordBinding = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded.reference(), binding.reference());
        assert_reference_and_redaction(&decoded);
    }

    #[test]
    fn binding_record_refuses_malformed_records_with_generic_errors() {
        let (v, i) = (vault_id(), item_id());
        let bad = [
            (
                format!(
                    r#"{{"version":1,"vaultId":"{v}","itemId":"{i}","secret":"raw-sentinel"}}"#
                ),
                "raw-sentinel",
            ),
            (
                format!(r#"{{"version":1,"vaultId":"{v}","vaultId":"{v}","itemId":"{i}"}}"#),
                "",
            ),
            (
                format!(r#"{{"version":2,"vaultId":"{v}","itemId":"{i}"}}"#),
                "",
            ),
            (
                format!(r#"{{"version":"1","vaultId":"{v}","itemId":"{i}"}}"#),
                "",
            ),
            (format!(r#"{{"version":1,"vaultId":"{v}"}}"#), ""),
            (
                format!(r#"{{"version":1,"vaultId":915733,"itemId":"{i}"}}"#),
                "915733",
            ),
            (
                format!(r#"{{"version":1,"vaultId":"RawSentinel","itemId":"{i}"}}"#),
                "RawSentinel",
            ),
        ];
        for (json, raw) in bad {
            let error = serde_json::from_str::<OnePasswordBinding>(&json)
                .expect_err("malformed record must be refused")
                .to_string();
            assert!(
                error.starts_with("invalid 1Password binding record"),
                "{error}"
            );
            if !raw.is_empty() {
                assert!(!error.contains(raw), "raw input echoed: {error}");
            }
        }
    }
}
