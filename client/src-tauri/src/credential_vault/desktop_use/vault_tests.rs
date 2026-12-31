use rete_module::manifest::Role;

use super::super::{
    CredentialProvider, FetchedCredential, Provider, ProviderFailure, VaultReference,
};
use super::*;

struct Fixed {
    provider: Provider,
    valid: bool,
}

impl CredentialProvider for Fixed {
    fn provider(&self) -> Provider {
        self.provider
    }

    fn fetch(&mut self, _reference: &VaultReference) -> Result<FetchedCredential, ProviderFailure> {
        let bytes = if self.valid {
            b"012345".to_vec()
        } else {
            b"01234x".to_vec()
        };
        Ok(FetchedCredential {
            bytes: zeroize::Zeroizing::new(bytes),
            generation: 1,
        })
    }
}

macro_rules! six_digit_use_once {
    ($name:ident, $provider:expr, $binding:expr) => {
        #[test]
        fn $name() {
            let binding = $binding;
            let consumer = Consumer::new(TEST_CONSUMER).expect("valid test consumer");
            for (valid, accepted) in [(true, true), (false, false)] {
                let mut vault = Vault::new(VaultGate {
                    runtime_enabled: true,
                    role: Role::Controller,
                    ..VaultGate::default()
                });
                vault.register_provider(Box::new(Fixed {
                    provider: $provider,
                    valid,
                }));
                vault.grant(&consumer, binding.reference().clone(), Privileges::READ);
                assert_eq!(
                    binding.use_once(&mut vault, &consumer, is_six_digits),
                    Ok(accepted)
                );
            }
        }
    };
}

#[cfg(feature = "vault-one-password")]
six_digit_use_once!(
    test_consumer_verifies_six_digits_via_use_once_one_password,
    Provider::OnePassword,
    OnePasswordBinding::new(&"a".repeat(26), &"b".repeat(26)).expect("valid synthetic binding")
);

#[cfg(feature = "vault-bitwarden")]
six_digit_use_once!(
    test_consumer_verifies_six_digits_via_use_once_bitwarden,
    Provider::Bitwarden,
    BitwardenBinding::new("3f2504e0-4f89-11d3-9a0c-0305e82c3301").expect("valid synthetic binding")
);
