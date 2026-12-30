use std::fmt;
use std::sync::{Arc, Mutex, Weak};

use zeroize::{Zeroize, Zeroizing};

use super::reference::{Consumer, ConsumerId, Provider, VaultReference};
use super::{Authority, VaultError};

/// One-use ephemeral credential leased from a provider to one authorized
/// consumer.
///
/// The lease is not cloneable and is not serializable. `Debug` never prints
/// the secret bytes. It is bound to the consumer, grant identifier and gate
/// epoch that authorized it, and the bytes are zeroized on consumption,
/// rejection or drop.
pub struct EphemeralCredential {
    provider: Provider,
    reference: VaultReference,
    generation: u64,
    consumer: ConsumerId,
    grant_id: u64,
    gate_epoch: u64,
    authority: Weak<Mutex<Authority>>,
    consumed: bool,
    value: Zeroizing<Vec<u8>>,
    #[cfg(test)]
    drop_probe: Option<Arc<Mutex<Option<Vec<u8>>>>>,
}

impl EphemeralCredential {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn new(
        provider: Provider,
        reference: VaultReference,
        generation: u64,
        consumer: ConsumerId,
        grant_id: u64,
        gate_epoch: u64,
        authority: Weak<Mutex<Authority>>,
        value: Zeroizing<Vec<u8>>,
    ) -> Self {
        Self {
            provider,
            reference,
            generation,
            consumer,
            grant_id,
            gate_epoch,
            authority,
            consumed: false,
            value,
            #[cfg(test)]
            drop_probe: None,
        }
    }

    /// Provider family that produced this credential.
    pub const fn provider(&self) -> Provider {
        self.provider
    }

    /// Typed reference that was fetched.
    pub fn reference(&self) -> &VaultReference {
        &self.reference
    }

    /// Fresh rotation generation assigned by the provider for this lease.
    pub const fn generation(&self) -> u64 {
        self.generation
    }

    /// Consumes the one-use lease, handing the bytes only to the bounded
    /// synchronous callback.
    ///
    /// Consumption requires the current authorized consumer and the exact
    /// grant and gate that issued the lease; a revoked, regranted or
    /// gate-changed authority rejects and zeroizes the secret. Any outcome
    /// burns the lease, including a wrong consumer or a rejected authorization.
    /// The authorization state is owned by the vault; if that vault has been
    /// dropped the lease fails closed. The closure must not retain copies of
    /// the secret beyond its ephemeral use.
    pub fn use_with(
        &mut self,
        consumer: &Consumer,
        use_secret: impl FnOnce(&[u8]) -> bool,
    ) -> Result<bool, VaultError> {
        if self.consumed {
            self.wipe();
            return Err(VaultError::CredentialConsumed);
        }
        self.consumed = true;

        let authorized = if consumer.id() != &self.consumer {
            Err(VaultError::PrivilegeRequired)
        } else {
            self.authority
                .upgrade()
                .ok_or(VaultError::PrivilegeRequired)
                .and_then(|authority| {
                    authority
                        .lock()
                        .map_err(|_| VaultError::PrivilegeRequired)
                        .and_then(|authority| {
                            authority.authorize_consumption(
                                &self.consumer,
                                &self.reference,
                                self.grant_id,
                                self.gate_epoch,
                            )
                        })
                })
        };
        if let Err(error) = authorized {
            self.wipe();
            return Err(error);
        }

        struct UseGuard<'a>(&'a mut EphemeralCredential);
        impl Drop for UseGuard<'_> {
            fn drop(&mut self) {
                self.0.wipe();
            }
        }

        let guard = UseGuard(self);
        let result = use_secret(guard.0.value.as_slice());
        drop(guard);
        Ok(result)
    }

    fn wipe(&mut self) {
        self.value.as_mut_slice().zeroize();
        #[cfg(test)]
        if let Some(probe) = &self.drop_probe {
            if let Ok(mut slot) = probe.lock() {
                *slot = Some(self.value.as_slice().to_vec());
            }
        }
    }

    #[cfg(test)]
    pub(super) fn observe_drop(&mut self, probe: Arc<Mutex<Option<Vec<u8>>>>) {
        self.drop_probe = Some(probe);
    }
}

impl fmt::Debug for EphemeralCredential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EphemeralCredential")
            .field("provider", &self.provider)
            .field("reference", &self.reference)
            .field("generation", &self.generation)
            .field("consumed", &self.consumed)
            .field("secret", &"[redacted]")
            .finish()
    }
}

impl Drop for EphemeralCredential {
    fn drop(&mut self) {
        self.wipe();
    }
}
