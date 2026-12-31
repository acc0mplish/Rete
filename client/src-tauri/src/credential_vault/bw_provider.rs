//! Explicit authorized local Bitwarden desktop provider: one fresh password
//! read per request, no caching, no fallback and data-free failures.

#![forbid(unsafe_code)]

use zeroize::Zeroizing;

use super::provider::{CredentialProvider, FetchedCredential, ProviderFailure};
use super::reference::{Provider, VaultReference};

/// Provider backed by the authorized local Bitwarden desktop user session.
/// Construct only through `Default`; the checked generation starts at zero.
#[derive(Default)]
pub(super) struct BitwardenProvider {
    generation: u64,
}

impl BitwardenProvider {
    /// Runs one retrieval closure against a validated reference. The generation
    /// advances only after a non-empty credential; overflow refuses up front.
    fn fetch_with<F>(
        &mut self,
        reference: &VaultReference,
        retrieve: F,
    ) -> Result<FetchedCredential, ProviderFailure>
    where
        F: FnOnce(&str) -> Result<Zeroizing<Vec<u8>>, ProviderFailure>,
    {
        super::BitwardenBinding::new(reference.id()).map_err(|_| ProviderFailure::WrongProvider)?;
        if reference.provider() != Provider::Bitwarden {
            return Err(ProviderFailure::WrongProvider);
        }
        let next = self
            .generation
            .checked_add(1)
            .ok_or(ProviderFailure::Unavailable)?;
        let bytes = retrieve(reference.id())?;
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

impl CredentialProvider for BitwardenProvider {
    fn provider(&self) -> Provider {
        Provider::Bitwarden
    }

    fn fetch(&mut self, reference: &VaultReference) -> Result<FetchedCredential, ProviderFailure> {
        self.fetch_with(reference, super::op_process::read_bitwarden_password)
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use zeroize::Zeroizing;

    use super::super::provider::{CredentialProvider, ProviderFailure};
    use super::super::reference::{Provider, VaultReference};
    use super::BitwardenProvider;

    const ITEM_ID: &str = "12345678-1234-1234-1234-123456789abc";

    fn reference(provider: Provider, id: &str) -> VaultReference {
        VaultReference::new(provider, id).expect("test reference is valid")
    }

    fn secret(text: &str) -> Result<Zeroizing<Vec<u8>>, ProviderFailure> {
        Ok(Zeroizing::new(text.as_bytes().to_vec()))
    }

    #[test]
    fn fetch_is_fresh_and_generation_increases_from_one() {
        let mut provider = BitwardenProvider::default();
        assert_eq!(CredentialProvider::provider(&provider), Provider::Bitwarden);
        let item = reference(Provider::Bitwarden, ITEM_ID);
        let calls = Cell::new(0);
        let mut read = |id: &str| {
            assert_eq!(id, ITEM_ID);
            calls.set(calls.get() + 1);
            secret(&format!("secret-{}", calls.get()))
        };
        let first = provider
            .fetch_with(&item, &mut read)
            .expect("first succeeds");
        let second = provider
            .fetch_with(&item, &mut read)
            .expect("second succeeds");
        assert_eq!((first.generation, second.generation), (1, 2));
        assert_eq!(first.bytes.as_slice(), b"secret-1");
        assert_eq!(second.bytes.as_slice(), b"secret-2");
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn failures_are_explicit_and_leave_generation_unchanged() {
        let mut provider = BitwardenProvider::default();
        let item = reference(Provider::Bitwarden, ITEM_ID);
        let first = provider
            .fetch_with(&item, |_| secret("first"))
            .expect("first");
        assert_eq!(first.generation, 1);
        let denied = provider.fetch_with(&item, |_| Err(ProviderFailure::Denied));
        assert!(matches!(denied, Err(ProviderFailure::Denied)));
        let empty = provider.fetch_with(&item, |_| Ok(Zeroizing::new(Vec::new())));
        assert!(matches!(empty, Err(ProviderFailure::EmptyCredential)));
        let next = provider
            .fetch_with(&item, |_| secret("second"))
            .expect("next");
        assert_eq!(next.generation, 2);
        assert_eq!(next.bytes.as_slice(), b"second");
    }

    #[test]
    fn generation_overflow_fails_closed_without_retrieval() {
        let mut provider = BitwardenProvider {
            generation: u64::MAX,
        };
        let item = reference(Provider::Bitwarden, ITEM_ID);
        let calls = Cell::new(0);
        let result = provider.fetch_with(&item, |_| {
            calls.set(calls.get() + 1);
            secret("overflow")
        });
        assert!(matches!(result, Err(ProviderFailure::Unavailable)));
        assert_eq!(provider.generation, u64::MAX);
        assert_eq!(calls.get(), 0);
    }

    #[test]
    fn wrong_provider_and_bad_id_are_rejected_before_password_read() {
        let mut provider = BitwardenProvider::default();
        let one_password = reference(Provider::OnePassword, ITEM_ID);
        let calls = Cell::new(0);
        let wrong = provider.fetch_with(&one_password, |_| {
            calls.set(calls.get() + 1);
            secret("wrong")
        });
        assert!(matches!(wrong, Err(ProviderFailure::WrongProvider)));
        assert_eq!(calls.get(), 0);
        let bad_id = reference(Provider::Bitwarden, "bad-id");
        let result = provider.fetch_with(&bad_id, |_| {
            calls.set(calls.get() + 1);
            secret("stub")
        });
        assert!(matches!(result, Err(ProviderFailure::WrongProvider)));
        assert_eq!(calls.get(), 0);
        assert_eq!(provider.generation, 0);
    }
}
