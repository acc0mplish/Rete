//! Explicit, authorized local vault first-pairing initiation (#115).
//!
//! The pairing value stays inside the one-use credential callback: it is
//! validated as exactly six ASCII digits, borrowed as `&str`, and handed only
//! to the existing `secure::initiate` handshake. Errors are redacted and never
//! carry a secret or an underlying provider/protocol message.

use std::fmt;

use rete_link::secure::{self, Initiator, InitiatorParams};

#[cfg(feature = "vault-bitwarden")]
use super::BitwardenBinding;
#[cfg(feature = "vault-one-password")]
use super::OnePasswordBinding;
use super::VaultError;
#[cfg(any(feature = "vault-bitwarden", feature = "vault-one-password"))]
use super::{Consumer, Vault};

/// Redacted failure at the vault pairing boundary.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum PairingError {
    /// The vault refused or failed the one-use credential request.
    Vault(VaultError),
    /// The explicit first-pair request was not well formed.
    InvalidRequest,
    /// The vault credential was not exactly six ASCII digits.
    InvalidPairing,
    /// The existing secure handshake declined to start.
    InitiationFailed,
}

impl fmt::Debug for PairingError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Vault(_) => "PairingError::Vault",
            Self::InvalidRequest => "PairingError::InvalidRequest",
            Self::InvalidPairing => "PairingError::InvalidPairing",
            Self::InitiationFailed => "PairingError::InitiationFailed",
        })
    }
}

impl fmt::Display for PairingError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Vault(_) => "credential vault request failed",
            Self::InvalidRequest => "invalid pairing request",
            Self::InvalidPairing => "invalid pairing credential",
            Self::InitiationFailed => "pairing initiation failed",
        })
    }
}

impl std::error::Error for PairingError {}

impl From<VaultError> for PairingError {
    fn from(error: VaultError) -> Self {
        Self::Vault(error)
    }
}

trait PairingDigits {
    fn pairing_digits(&self) -> Option<&str>;
}

impl PairingDigits for [u8] {
    fn pairing_digits(&self) -> Option<&str> {
        if self.len() != 6 || !self.iter().all(u8::is_ascii_digit) {
            return None;
        }
        std::str::from_utf8(self).ok()
    }
}

macro_rules! impl_pairing {
    ($binding:ident) => {
        impl $binding {
            /// Grant consumer bound to one six-digit pairing control code.
            pub fn pairing_consumer(code: u32) -> Result<Consumer, PairingError> {
                if !(100_000..=999_999).contains(&code) {
                    return Err(PairingError::InvalidRequest);
                }
                Consumer::new(format!("pair.device.{code}"))
                    .map_err(|_| PairingError::InvalidRequest)
            }

            /// Starts an explicit authorized first pairing using a one-use vault value.
            ///
            /// Requests that already carry a known host key or an externally supplied
            /// pairing code are rejected before any vault fetch. The fetched six-digit
            /// pairing value is borrowed only inside the one-use callback and passed
            /// to the unchanged `secure::initiate` handshake.
            pub(super) fn initiate_pairing(
                &self,
                vault: &mut Vault,
                params: InitiatorParams<'_>,
            ) -> Result<(Initiator, Vec<u8>), PairingError> {
                if params.host_key.is_some()
                    || params.pairing.is_some()
                    || params.intro.privacy
                    || !matches!(
                        &params.intro.mode,
                        rete_proto::handshake::SessionMode::Desktop
                            | rete_proto::handshake::SessionMode::ViewOnly
                    )
                {
                    return Err(PairingError::InvalidRequest);
                }
                let consumer = Self::pairing_consumer(params.code)?;

                let code = params.code;
                let me = params.me;
                let intro = params.intro;

                let mut outcome: Option<Result<(Initiator, Vec<u8>), PairingError>> = None;
                let used = self
                    .use_once(vault, &consumer, |value| {
                        let Some(pairing) = value.pairing_digits() else {
                            outcome = Some(Err(PairingError::InvalidPairing));
                            return false;
                        };
                        let fresh = InitiatorParams {
                            code,
                            me,
                            host_key: None,
                            pairing: Some(pairing),
                            intro,
                        };
                        match secure::initiate(fresh) {
                            Ok(pair) => {
                                outcome = Some(Ok(pair));
                                true
                            }
                            Err(_) => {
                                outcome = Some(Err(PairingError::InitiationFailed));
                                false
                            }
                        }
                    })
                    .map_err(PairingError::Vault)?;

                match outcome {
                    Some(Ok(pair)) if used => Ok(pair),
                    Some(Err(error)) => Err(error),
                    _ => Err(PairingError::InitiationFailed),
                }
            }
        }
    };
}

#[cfg(feature = "vault-bitwarden")]
impl_pairing!(BitwardenBinding);

#[cfg(feature = "vault-one-password")]
impl_pairing!(OnePasswordBinding);

#[cfg(all(test, feature = "vault-one-password"))]
mod tests {
    use super::{PairingError, Vault};
    use crate::credential_vault::{OnePasswordBinding, VaultGate};
    use rete_link::secure::{self, Identity, InitiatorParams};
    use rete_proto::handshake::SessionMode;

    #[test]
    fn rejects_terminal_and_privacy_before_vault_fetch() {
        let me = Identity::generate();
        let binding =
            OnePasswordBinding::new(&"a".repeat(26), &"b".repeat(26)).expect("valid fixture");
        let mut vault = Vault::new(VaultGate::default());
        let mut intro = secure::controller_intro(
            "fixture",
            "macos",
            Default::default(),
            false,
            Vec::new(),
            false,
        );

        intro.mode = SessionMode::Terminal;
        let terminal = binding.initiate_pairing(
            &mut vault,
            InitiatorParams {
                code: 123_456,
                me: &me,
                host_key: None,
                pairing: None,
                intro: &intro,
            },
        );
        assert!(matches!(terminal, Err(PairingError::InvalidRequest)));
        assert!(vault.audit().is_empty());

        intro.mode = SessionMode::Desktop;
        intro.privacy = true;
        let private = binding.initiate_pairing(
            &mut vault,
            InitiatorParams {
                code: 123_456,
                me: &me,
                host_key: None,
                pairing: None,
                intro: &intro,
            },
        );
        assert!(matches!(private, Err(PairingError::InvalidRequest)));
        assert!(vault.audit().is_empty());
    }
}
