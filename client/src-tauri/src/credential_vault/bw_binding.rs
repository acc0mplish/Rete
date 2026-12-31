//! Reference-only binding to one Bitwarden desktop item.
//!
//! Only a canonical, lowercase, non-zero UUID item identifier is accepted;
//! titles, URLs, credentials and raw provider errors never enter the binding.

use std::fmt;

use serde::de::{self, Deserializer};
use serde::ser::{self, SerializeStruct, Serializer};
use serde::{Deserialize, Serialize};

use super::bw_provider::BitwardenProvider;
use super::reference::{Consumer, IdentifierError, Provider, VaultReference};
use super::{Vault, VaultError};

const RECORD_VERSION: u64 = 1;
const RECORD_ERROR: &str = "invalid Bitwarden binding record";
const UUID_LEN: usize = 36;

fn validate_item_id(item_id: &str) -> Result<(), IdentifierError> {
    let bytes = item_id.as_bytes();
    match bytes.len() {
        0 => return Err(IdentifierError::Empty),
        n if n > UUID_LEN => return Err(IdentifierError::TooLong),
        n if n != UUID_LEN => return Err(IdentifierError::InvalidCharacter),
        _ => {}
    }
    let mut nonzero = false;
    for (index, &byte) in bytes.iter().enumerate() {
        let valid = if matches!(index, 8 | 13 | 18 | 23) {
            byte == b'-'
        } else {
            matches!(byte, b'0'..=b'9' | b'a'..=b'f')
        };
        if !valid {
            return Err(IdentifierError::InvalidCharacter);
        }
        if byte != b'-' && byte != b'0' {
            nonzero = true;
        }
    }
    if nonzero {
        Ok(())
    } else {
        Err(IdentifierError::InvalidCharacter)
    }
}

fn parse(item_id: &str) -> Result<VaultReference, IdentifierError> {
    validate_item_id(item_id)?;
    VaultReference::new(Provider::Bitwarden, item_id)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct BindingRecord {
    version: u64,
    item_id: String,
}

/// Reference-only binding to one Bitwarden desktop credential.
///
/// It stores no secret, grants nothing and never contacts the provider by itself.
pub struct BitwardenBinding {
    reference: VaultReference,
}

impl BitwardenBinding {
    /// Validates a canonical, lowercase, non-zero UUID item identifier.
    pub fn new(item_id: &str) -> Result<Self, IdentifierError> {
        Ok(Self {
            reference: parse(item_id)?,
        })
    }

    /// Typed Bitwarden reference carried by this binding.
    pub fn reference(&self) -> &VaultReference {
        &self.reference
    }

    /// Registers the default Bitwarden provider without granting access.
    pub fn install(&self, vault: &mut Vault) {
        vault.register_provider(Box::new(BitwardenProvider::default()));
    }

    /// Requests one fresh ephemeral credential for an explicitly granted consumer.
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

impl Serialize for BitwardenBinding {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let item_id = self.reference.id();
        if self.reference.provider() != Provider::Bitwarden || validate_item_id(item_id).is_err() {
            return Err(ser::Error::custom(RECORD_ERROR));
        }
        let mut record = serializer.serialize_struct("BitwardenBinding", 2)?;
        record.serialize_field("version", &RECORD_VERSION)?;
        record.serialize_field("itemId", item_id)?;
        record.end()
    }
}

impl<'de> Deserialize<'de> for BitwardenBinding {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let record = BindingRecord::deserialize(deserializer)
            .map_err(|_| <D::Error as de::Error>::custom(RECORD_ERROR))?;
        if record.version != RECORD_VERSION {
            return Err(<D::Error as de::Error>::custom(RECORD_ERROR));
        }
        BitwardenBinding::new(&record.item_id)
            .map_err(|_| <D::Error as de::Error>::custom(RECORD_ERROR))
    }
}

impl fmt::Debug for BitwardenBinding {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BitwardenBinding")
            .field("provider", &self.reference.provider())
            .field("reference", &"[redacted]")
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::BitwardenBinding;
    use crate::credential_vault::{
        Consumer, Privileges, Provider, SyntheticProvider, Vault, VaultError, VaultGate,
    };
    use rete_module::reason::ReasonCode;

    const ITEM_ID: &str = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";

    fn consumer(id: &str) -> Consumer {
        Consumer::new(id).expect("valid consumer id")
    }

    fn assert_reference_and_redaction(binding: &BitwardenBinding) {
        assert_eq!(binding.reference().provider(), Provider::Bitwarden);
        assert_eq!(binding.reference().id(), ITEM_ID);
        let debug = format!("{binding:?}");
        assert!(!debug.contains(ITEM_ID));
        assert!(debug.contains("redacted"));
    }

    #[test]
    fn accepts_only_canonical_nonzero_lowercase_uuid_item_ids() {
        let good = [
            ITEM_ID,
            "00000000-0000-0000-0000-000000000001",
            "ffffffff-ffff-ffff-ffff-ffffffffffff",
        ];
        for raw in good {
            let binding = BitwardenBinding::new(raw).expect("valid UUID item id");
            assert_eq!(binding.reference().id(), raw);
        }
        let bad = [
            "",
            "0",
            "00000000-0000-0000-0000-000000000000",
            "3F2504E0-4F89-11D3-9A0C-0305E82C3301",
            "3f2504e0_4f89-11d3-9a0c-0305e82c3301",
            "3f2504e04f8911d39a0c0305e82c3301",
            "3f2504e0-4f89-11d3-9a0c-0305e82c330",
            "3f2504e0-4f89-11d3-9a0c-0305e82c33011",
            "3f2504e0-4f89-11d3-9a0c-0305e82c330g",
            "3f2504e0-4f89-11d3-9a0c-0305e82c33-1",
            "my-login-title",
            "https://vault.bitwarden.com/app",
            "3f2504e0-4f89-11d3-9a0c-0305e82c3301.extra",
        ];
        for raw in bad {
            assert!(BitwardenBinding::new(raw).is_err(), "accepted {raw:?}");
        }
    }

    #[test]
    fn deny_without_grant_and_binding_never_self_grants() {
        let binding = BitwardenBinding::new(ITEM_ID).expect("valid binding");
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
        let result = binding.use_once(&mut vault, &authorized, |_| true);
        assert_eq!(result, Err(VaultError::PrivilegeRequired));
        assert_eq!(vault.audit().len(), 2);
    }

    #[test]
    fn disabled_gate_denies_without_callback() {
        let binding = BitwardenBinding::new(ITEM_ID).expect("valid binding");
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
        let binding = BitwardenBinding::new(ITEM_ID).expect("valid binding");
        assert_reference_and_redaction(&binding);
        let synthetic = SyntheticProvider::bitwarden([binding.reference().clone()]);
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
                Provider::Bitwarden,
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
        let binding = BitwardenBinding::new(ITEM_ID).unwrap();
        let encoded = serde_json::to_string(&binding).unwrap();
        assert_eq!(encoded, format!(r#"{{"version":1,"itemId":"{ITEM_ID}"}}"#));
        let decoded: BitwardenBinding = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded.reference(), binding.reference());
        assert_reference_and_redaction(&decoded);
    }

    #[test]
    fn binding_record_refuses_malformed_records_with_generic_errors() {
        let id = ITEM_ID;
        let bad = [
            (
                format!(r#"{{"version":1,"itemId":"{id}","secret":"raw-sentinel"}}"#),
                "raw-sentinel",
            ),
            (
                format!(r#"{{"version":1,"itemId":"{id}","itemId":"{id}"}}"#),
                "",
            ),
            (format!(r#"{{"version":2,"itemId":"{id}"}}"#), ""),
            (format!(r#"{{"version":"1","itemId":"{id}"}}"#), ""),
            (r#"{"version":1}"#.to_owned(), ""),
            (r#"{"version":1,"itemId":915733}"#.to_owned(), "915733"),
            (
                r#"{"version":1,"itemId":"RawSentinel"}"#.to_owned(),
                "RawSentinel",
            ),
            (
                format!(r#"{{"version":1,"itemId":"{}"}}"#, id.to_ascii_uppercase()),
                "3F2504E0",
            ),
            (
                r#"{"version":1,"itemId":"00000000-0000-0000-0000-000000000000"}"#.to_owned(),
                "00000000",
            ),
            (
                r#"{"version":1,"itemId":"https://vault.bitwarden.com/app"}"#.to_owned(),
                "vault.bitwarden.com",
            ),
        ];
        for (json, raw) in bad {
            let error = serde_json::from_str::<BitwardenBinding>(&json)
                .expect_err("refused")
                .to_string();
            assert!(
                error.starts_with("invalid Bitwarden binding record"),
                "{error}"
            );
            if !raw.is_empty() {
                assert!(!error.contains(raw), "raw input echoed: {error}");
            }
        }
    }
}
