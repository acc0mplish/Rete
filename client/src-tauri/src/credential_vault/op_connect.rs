//! First-pairing connection for an explicitly installed 1Password binding.

use std::sync::Arc;

use rete_link::Problem;
use rete_link::controller::{ConnectOptions, ControllerService, Frontend, SessionInfo, SessionUi};

use super::{OnePasswordBinding, PairingError, Vault};

impl OnePasswordBinding {
    /// Connects the first pairing through the caller's already authorized
    /// 1Password binding for an explicit local 1Password desktop user.
    ///
    /// The caller must have already explicitly installed this binding, checked
    /// its authority, and granted `Self::pairing_consumer(numeric_code)` for
    /// this reference. Run this from a dedicated blocking worker with an active
    /// runtime. This path has no fallback and does not save a host or resume
    /// state. Raw credentials must never be sent to IPC, logs, files, or remote
    /// input.
    pub async fn connect_first_pairing(
        &self,
        vault: &mut Vault,
        service: &ControllerService,
        code: &str,
        opts: ConnectOptions,
        ui: Arc<dyn SessionUi>,
        frontend: Frontend,
    ) -> Result<Result<SessionInfo, Problem>, PairingError> {
        service
            .connect_first_pairing(code, opts, ui, frontend, |params| {
                self.initiate_pairing(vault, params)
            })
            .await
    }
}
