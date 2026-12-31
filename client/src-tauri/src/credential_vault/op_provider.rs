//! Explicit authorized local 1Password desktop provider.
//!
//! Each request resolves the typed reference to an `op://` URI and reads one
//! fresh password through the local process boundary. No credential is cached,
//! logged or retained between calls; failures propagate as closed provider
//! failures and leave the generation counter unchanged.

use zeroize::Zeroizing;

use super::provider::{CredentialProvider, FetchedCredential, ProviderFailure};
use super::reference::{Provider, VaultReference};

/// Provider backed by the local 1Password desktop user session.
///
/// Construct only through `Default`; the checked generation counter starts at
/// zero and the first successfully issued credential reports generation one.
#[derive(Default)]
pub(super) struct OnePasswordProvider {
    generation: u64,
}

impl OnePasswordProvider {
    /// Runs one retrieval closure against a checked, fail-closed generation.
    ///
    /// The closure is invoked fresh on every call, so tests can exercise
    /// success, failure and malformed-reference paths without contacting any
    /// process. The generation advances only after a non-empty credential is
    /// obtained; overflow refuses before touching the provider.
    fn fetch_with<F>(
        &mut self,
        reference: &VaultReference,
        retrieve: F,
    ) -> Result<FetchedCredential, ProviderFailure>
    where
        F: FnOnce() -> Result<Zeroizing<Vec<u8>>, ProviderFailure>,
    {
        if reference.provider() != Provider::OnePassword {
            return Err(ProviderFailure::WrongProvider);
        }
        let next = self
            .generation
            .checked_add(1)
            .ok_or(ProviderFailure::Unavailable)?;
        let bytes = retrieve()?;
        if bytes.is_empty() {
            return Err(ProviderFailure::EmptyCredential);
        }
        self.generation = next;
        Ok(FetchedCredential {
            bytes,
            generation: next,
        })
    }
}

impl CredentialProvider for OnePasswordProvider {
    fn provider(&self) -> Provider {
        Provider::OnePassword
    }

    fn fetch(&mut self, reference: &VaultReference) -> Result<FetchedCredential, ProviderFailure> {
        self.fetch_with(reference, || {
            let uri = super::op_reference::uri(reference)?;
            super::op_process::read_password(&uri)
        })
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use zeroize::Zeroizing;

    use super::super::provider::ProviderFailure;
    use super::super::reference::{Provider, VaultReference};
    use super::OnePasswordProvider;

    fn reference(provider: Provider, id: &str) -> VaultReference {
        VaultReference::new(provider, id).expect("test reference is valid")
    }

    #[test]
    fn provider_family_is_one_password() {
        assert_eq!(
            super::super::provider::CredentialProvider::provider(&OnePasswordProvider::default()),
            Provider::OnePassword
        );
    }

    #[test]
    fn fetch_is_fresh_and_generation_increases_from_one() {
        let mut provider = OnePasswordProvider::default();
        let item = reference(Provider::OnePassword, "item-1");
        let calls = Cell::new(0);

        let first = provider
            .fetch_with(&item, || {
                calls.set(calls.get() + 1);
                Ok(Zeroizing::new(
                    format!("secret-{}", calls.get()).into_bytes(),
                ))
            })
            .expect("first fetch succeeds");
        let second = provider
            .fetch_with(&item, || {
                calls.set(calls.get() + 1);
                Ok(Zeroizing::new(
                    format!("secret-{}", calls.get()).into_bytes(),
                ))
            })
            .expect("second fetch succeeds");

        assert_eq!(first.generation, 1);
        assert_eq!(second.generation, 2);
        assert_eq!(first.bytes.as_slice(), b"secret-1");
        assert_eq!(second.bytes.as_slice(), b"secret-2");
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn failures_are_explicit_and_leave_generation_unchanged() {
        let mut provider = OnePasswordProvider::default();
        let item = reference(Provider::OnePassword, "item-1");

        let first = provider
            .fetch_with(&item, || Ok(Zeroizing::new(b"first".to_vec())))
            .expect("first fetch succeeds");
        assert_eq!(first.generation, 1);

        let denied = provider.fetch_with(&item, || Err(ProviderFailure::Denied));
        assert!(matches!(denied, Err(ProviderFailure::Denied)));

        let empty = provider.fetch_with(&item, || Ok(Zeroizing::new(Vec::new())));
        assert!(matches!(empty, Err(ProviderFailure::EmptyCredential)));

        let next = provider
            .fetch_with(&item, || Ok(Zeroizing::new(b"second".to_vec())))
            .expect("next fetch succeeds");
        assert_eq!(next.generation, 2);
        assert_eq!(next.bytes.as_slice(), b"second");
    }

    #[test]
    fn generation_overflow_fails_closed_without_retrieval() {
        let mut provider = OnePasswordProvider {
            generation: u64::MAX,
        };
        let item = reference(Provider::OnePassword, "item-1");
        let calls = Cell::new(0);

        let result = provider.fetch_with(&item, || {
            calls.set(calls.get() + 1);
            Ok(Zeroizing::new(b"overflow".to_vec()))
        });

        assert!(matches!(result, Err(ProviderFailure::Unavailable)));
        assert_eq!(provider.generation, u64::MAX);
        assert_eq!(calls.get(), 0);
    }

    #[test]
    fn wrong_provider_and_bad_id_are_rejected_before_password_read() {
        let mut provider = OnePasswordProvider::default();
        let bitwarden = reference(Provider::Bitwarden, "item-1");
        let calls = Cell::new(0);

        let wrong = provider.fetch_with(&bitwarden, || {
            calls.set(calls.get() + 1);
            Ok(Zeroizing::new(b"wrong".to_vec()))
        });
        assert!(matches!(wrong, Err(ProviderFailure::WrongProvider)));
        assert_eq!(calls.get(), 0);

        let bad_id = reference(Provider::OnePassword, "bad-id");
        let read = Cell::new(false);
        let result = provider.fetch_with(&bad_id, || {
            let _uri = super::super::op_reference::uri(&bad_id)?;
            read.set(true);
            Ok(Zeroizing::new(b"stub".to_vec()))
        });
        assert!(matches!(result, Err(ProviderFailure::WrongProvider)));
        assert!(!read.get());
        assert_eq!(provider.generation, 0);
    }
}
