#[cfg(test)]
use std::collections::BTreeSet;
use std::fmt;
#[cfg(test)]
use std::io::Write;
#[cfg(test)]
use std::sync::{Arc, Mutex};

use zeroize::Zeroizing;

use super::reference::{Provider, VaultReference};

/// Explicit provider failure. Never carries credential bytes or raw errors.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProviderFailure {
    /// The provider cannot be reached or is not running.
    Unavailable,
    /// The provider refused access for the requesting identity.
    Denied,
    /// The provider request was cancelled before a credential was issued.
    Cancelled,
    WrongProvider,
    NotFound,
    EmptyCredential,
}

/// Opaque provider response handed only to the vault boundary.
pub struct FetchedCredential {
    pub(super) bytes: Zeroizing<Vec<u8>>,
    pub(super) generation: u64,
}

impl fmt::Debug for FetchedCredential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FetchedCredential")
            .field("generation", &self.generation)
            .field("bytes", &"[redacted]")
            .finish()
    }
}

/// Local provider seam. Implementations must return a fresh value per call or
/// an explicit failure; they must not keep a plaintext fallback.
pub trait CredentialProvider {
    /// Provider family implemented by this instance.
    fn provider(&self) -> Provider;

    /// Fetches one fresh credential for `reference`.
    fn fetch(&mut self, reference: &VaultReference) -> Result<FetchedCredential, ProviderFailure>;
}

#[cfg(test)]
struct SyntheticState {
    references: BTreeSet<VaultReference>,
    online: bool,
    denied: bool,
    cancelled: bool,
    rotations: u64,
}

/// Strictly synthetic in-memory provider for local proof tests.
///
/// State contains only allowed references, availability and a rotation counter;
/// no secret bytes are stored between requests. The cloneable handle shares
/// that state with the vault so tests can simulate provider unavailability and
/// observe rotation count without exposing any credential material.
#[cfg(test)]
#[derive(Clone)]
pub struct SyntheticProvider {
    kind: Provider,
    state: Arc<Mutex<SyntheticState>>,
}

#[cfg(test)]
impl fmt::Debug for SyntheticProvider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SyntheticProvider")
            .field("kind", &self.kind)
            .field("state", &"[synthetic]")
            .finish()
    }
}

#[cfg(test)]
impl SyntheticProvider {
    /// Synthetic 1Password provider containing the supplied references.
    pub fn one_password(references: impl IntoIterator<Item = VaultReference>) -> Self {
        Self::new(Provider::OnePassword, references)
    }

    /// Synthetic Bitwarden provider containing the supplied references.
    pub fn bitwarden(references: impl IntoIterator<Item = VaultReference>) -> Self {
        Self::new(Provider::Bitwarden, references)
    }

    fn new(kind: Provider, references: impl IntoIterator<Item = VaultReference>) -> Self {
        let references = references
            .into_iter()
            .filter(|reference| reference.provider() == kind)
            .collect();
        Self {
            kind,
            state: Arc::new(Mutex::new(SyntheticState {
                references,
                online: true,
                denied: false,
                cancelled: false,
                rotations: 0,
            })),
        }
    }

    /// Makes subsequent fetches fail explicitly with `Unavailable`.
    pub fn offline(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.online = false;
        }
    }

    /// Restores availability.
    pub fn online(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.online = true;
        }
    }

    /// Makes subsequent fetches fail explicitly with `Denied`.
    pub fn deny(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.denied = true;
        }
    }

    /// Makes subsequent fetches fail explicitly with `Cancelled`.
    pub fn cancel(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.cancelled = true;
        }
    }

    /// Clears every simulated fault and restores normal availability.
    pub fn reset(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.online = true;
            state.denied = false;
            state.cancelled = false;
        }
    }

    /// Number of successful synthetic rotations served.
    pub fn rotations(&self) -> u64 {
        self.state.lock().map(|state| state.rotations).unwrap_or(0)
    }
}

#[cfg(test)]
impl CredentialProvider for SyntheticProvider {
    fn provider(&self) -> Provider {
        self.kind
    }

    fn fetch(&mut self, reference: &VaultReference) -> Result<FetchedCredential, ProviderFailure> {
        if reference.provider() != self.kind {
            return Err(ProviderFailure::WrongProvider);
        }
        let mut state = self
            .state
            .lock()
            .map_err(|_| ProviderFailure::Unavailable)?;
        if !state.online {
            return Err(ProviderFailure::Unavailable);
        }
        if state.denied {
            return Err(ProviderFailure::Denied);
        }
        if state.cancelled {
            return Err(ProviderFailure::Cancelled);
        }
        if !state.references.contains(reference) {
            return Err(ProviderFailure::NotFound);
        }
        let generation = state
            .rotations
            .checked_add(1)
            .ok_or(ProviderFailure::Unavailable)?;
        state.rotations = generation;
        let bytes = synthetic_secret(self.kind, reference, generation);
        if bytes.is_empty() {
            return Err(ProviderFailure::EmptyCredential);
        }
        Ok(FetchedCredential { bytes, generation })
    }
}

/// Builds a clearly synthetic value in a zeroizing buffer.
///
/// This is a local proof fixture, not a format for real credentials.
#[cfg(test)]
pub(super) fn synthetic_secret(
    kind: Provider,
    reference: &VaultReference,
    generation: u64,
) -> Zeroizing<Vec<u8>> {
    let mut bytes = Zeroizing::new(Vec::new());
    let _ = write!(
        &mut *bytes,
        "rete-synthetic-secret:{}:{}:rotation-{generation}",
        kind.as_str(),
        reference.id()
    );
    bytes
}
