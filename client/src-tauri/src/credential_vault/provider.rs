use std::collections::BTreeSet;
use std::fmt;
use std::io::Write;
use std::sync::{Arc, Mutex};

use zeroize::Zeroizing;

use super::reference::{Provider, VaultReference};

/// Explicit provider failure. Never carries credential bytes or raw errors.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProviderFailure {
    Unavailable,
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

struct SyntheticState {
    references: BTreeSet<VaultReference>,
    online: bool,
    rotations: u64,
}

/// Strictly synthetic in-memory provider for local proof tests.
///
/// State contains only allowed references, availability and a rotation counter;
/// no secret bytes are stored between requests. The cloneable handle shares
/// that state with the vault so tests can simulate provider unavailability and
/// observe rotation count without exposing any credential material.
#[derive(Clone)]
pub struct SyntheticProvider {
    kind: Provider,
    state: Arc<Mutex<SyntheticState>>,
}

impl fmt::Debug for SyntheticProvider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SyntheticProvider")
            .field("kind", &self.kind)
            .field("state", &"[synthetic]")
            .finish()
    }
}

impl SyntheticProvider {
    /// Synthetic 1Password provider containing the supplied references.
    pub fn one_password(references: impl IntoIterator<Item = VaultReference>) -> Self {
        Self::new(Provider::OnePassword, references)
    }

    /// Synthetic OpenBao provider containing the supplied references.
    pub fn open_bao(references: impl IntoIterator<Item = VaultReference>) -> Self {
        Self::new(Provider::OpenBao, references)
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

    /// Number of successful synthetic rotations served.
    pub fn rotations(&self) -> u64 {
        self.state.lock().map(|state| state.rotations).unwrap_or(0)
    }
}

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
