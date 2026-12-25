//! Remote approval host client: registration, 2-second polling, deadline
//! handling and decision verification.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use airhand_module::identity::{IdentityCrypto, OrgPin};
use airhand_module::pending::APPROVAL_TIMEOUT_SECS;
use airhand_module::reason::ReasonCode;

use crate::decision::{DecisionValue, VerifiedApproval};
use crate::error::{ApprovalError, TransportError};
use crate::grant::ApprovalGrantBinding;
use crate::poll_auth::PollAuthPayload;
use crate::registration::RegistrationPayload;
use crate::response::PollingResponse;
use crate::revocation::RevocationTracker;
use crate::transport::{ApprovalTransport, Endpoint};
use crate::{
    ApprovalContext, DeviceKeySigner, PollNonceSource, RequestId, VerifiedAdminCertificate,
};

/// Default host polling interval for the organization approval server.
pub const DEFAULT_POLL_INTERVAL_SECS: u64 = 2;

/// Default approval timeout from the M0-08 timeout origin.
pub const DEFAULT_APPROVAL_TIMEOUT_SECS: u64 = APPROVAL_TIMEOUT_SECS;

/// Configuration for the host remote approval channel.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteApprovalConfig {
    /// Configurable organization endpoint passed to the transport.
    pub endpoint: Endpoint,
    /// Polling cadence in seconds (default 2).
    pub poll_interval_secs: u64,
    /// Approval timeout in seconds from the timeout origin (default 60).
    pub timeout_secs: u64,
}

impl RemoteApprovalConfig {
    /// Creates a configuration with the frozen 2-second poll interval and
    /// 60-second timeout for `endpoint`.
    pub fn new(endpoint: Endpoint) -> Self {
        Self {
            endpoint,
            poll_interval_secs: DEFAULT_POLL_INTERVAL_SECS,
            timeout_secs: DEFAULT_APPROVAL_TIMEOUT_SECS,
        }
    }

    /// Overrides the polling interval in seconds.
    pub fn with_poll_interval_secs(mut self, seconds: u64) -> Self {
        self.poll_interval_secs = seconds;
        self
    }

    /// Overrides the approval timeout in seconds.
    pub fn with_timeout_secs(mut self, seconds: u64) -> Self {
        self.timeout_secs = seconds;
        self
    }

    fn validate(&self) -> Result<(), ApprovalError> {
        if self.poll_interval_secs == 0 {
            return Err(ApprovalError::InvalidConfig(
                "poll_interval_secs must be positive",
            ));
        }
        if self.timeout_secs == 0 {
            return Err(ApprovalError::InvalidConfig(
                "timeout_secs must be positive",
            ));
        }
        Ok(())
    }
}

/// Clock port supplying Unix seconds to the polling loop.
pub trait Clock {
    /// Returns the current Unix time in seconds.
    fn now_unix(&self) -> u64;
}

/// Sleep port used between polls.
pub trait Sleeper {
    /// Sleeps for `seconds`.
    fn sleep_secs(&mut self, seconds: u64);
}

/// Wall-clock Unix seconds source.
#[derive(Clone, Copy, Debug, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_unix(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_secs())
            .unwrap_or(0)
    }
}

/// Thread-sleeping sleeper implementation.
#[derive(Clone, Copy, Debug, Default)]
pub struct ThreadSleeper;

impl Sleeper for ThreadSleeper {
    fn sleep_secs(&mut self, seconds: u64) {
        std::thread::sleep(Duration::from_secs(seconds));
    }
}

/// Which deadline ended the polling loop.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TimeoutCause {
    /// The grant expiry instant was the earlier deadline.
    RequestExpired,
    /// The approval timeout from its M0-08 origin was the earlier deadline.
    PollingTimeout,
}

/// Result of the remote approval polling loop.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RemoteApprovalOutcome {
    /// A signed approval decision verified and the grant binding is ready for
    /// single-use consumption.
    Approved {
        /// Verified signed decision and bound request fields.
        approval: VerifiedApproval,
        /// Verified administrator certificate.
        certificate: VerifiedAdminCertificate,
        /// Accepted revocation-list version.
        revocation_version: u64,
        /// Local grant ledger binding for this request.
        grant: ApprovalGrantBinding,
    },
    /// A signed denial decision verified.
    Denied {
        /// Verified signed decision and bound request fields.
        approval: VerifiedApproval,
        /// Verified administrator certificate.
        certificate: VerifiedAdminCertificate,
        /// Accepted revocation-list version.
        revocation_version: u64,
    },
    /// No valid decision arrived before the deadline.
    TimedOut {
        /// Request identifier that timed out.
        request_id: RequestId,
        /// Absolute deadline instant in Unix seconds.
        deadline: u64,
        /// Which deadline was earlier.
        cause: TimeoutCause,
    },
}

impl RemoteApprovalOutcome {
    /// Request identifier this outcome belongs to.
    pub const fn request_id(&self) -> RequestId {
        match self {
            Self::Approved { approval, .. } | Self::Denied { approval, .. } => {
                approval.request_id()
            }
            Self::TimedOut { request_id, .. } => *request_id,
        }
    }

    /// Returns `true` only for an approved outcome.
    pub const fn is_approved(&self) -> bool {
        matches!(self, Self::Approved { .. })
    }

    /// Verified approval or denial details, if a decision arrived.
    pub const fn approval(&self) -> Option<&VerifiedApproval> {
        match self {
            Self::Approved { approval, .. } | Self::Denied { approval, .. } => Some(approval),
            Self::TimedOut { .. } => None,
        }
    }

    /// Grant binding for an approved outcome.
    pub const fn grant_binding(&self) -> Option<&ApprovalGrantBinding> {
        match self {
            Self::Approved { grant, .. } => Some(grant),
            _ => None,
        }
    }

    /// Maps denial and timeout to `approval_denied`; approval has no reason.
    pub const fn reason_code(&self) -> Option<ReasonCode> {
        match self {
            Self::Approved { .. } => None,
            Self::Denied { .. } | Self::TimedOut { .. } => Some(ReasonCode::ApprovalDenied),
        }
    }
}

/// Stateful host remote approval channel.
///
/// The channel keeps the last accepted revocation-list version across polls
/// (and across calls on the same channel), so version replay and stale lists
/// are rejected consistently. The version state is in memory by default; hosts
/// that need replay protection across restarts persist
/// [`RemoteApprovalChannel::export_state`] and restore it through
/// [`RemoteApprovalChannel::restore_state`] (no storage path is chosen by this
/// crate pending the M1 audit/storage ownership decision).
#[derive(Clone, Debug)]
pub struct RemoteApprovalChannel {
    config: RemoteApprovalConfig,
    revocations: RevocationTracker,
}

impl RemoteApprovalChannel {
    /// Creates a channel with `config` and no revocation-list history.
    pub fn new(config: RemoteApprovalConfig) -> Self {
        Self {
            config,
            revocations: RevocationTracker::new(),
        }
    }

    /// Restores a channel from state exported by
    /// [`RemoteApprovalChannel::export_state`].
    ///
    /// The restored revocation state is signature-verified under `pin`;
    /// tampered state or state for another organization key is rejected.
    pub fn restore_state(
        config: RemoteApprovalConfig,
        pin: &OrgPin,
        crypto: &impl IdentityCrypto,
        state: &[u8],
    ) -> Result<Self, ApprovalError> {
        Ok(Self {
            config,
            revocations: RevocationTracker::restore_state(crypto, pin, state)?,
        })
    }

    /// Exports the monotonic revocation-list state for durable persistence.
    pub fn export_state(&self) -> Result<Vec<u8>, ApprovalError> {
        self.revocations.export_state()
    }

    /// Returns the channel configuration including the configurable endpoint.
    pub const fn config(&self) -> &RemoteApprovalConfig {
        &self.config
    }

    /// Returns the last accepted revocation-list version, if any.
    pub const fn last_revocation_version(&self) -> Option<u64> {
        self.revocations.last_version()
    }

    fn deadline(&self, context: &ApprovalContext, timeout_origin: u64) -> (u64, TimeoutCause) {
        let expiry_deadline = context.expires_at;
        let timeout_deadline = timeout_origin.saturating_add(self.config.timeout_secs);
        if expiry_deadline <= timeout_deadline {
            (expiry_deadline, TimeoutCause::RequestExpired)
        } else {
            (timeout_deadline, TimeoutCause::PollingTimeout)
        }
    }

    /// Registers the approval request and polls until a verified decision or
    /// the deadline.
    ///
    /// `timeout_origin` is the M0-08 timeout origin instant: standalone
    /// sessions use intermediate-state entry and desktop subsessions use
    /// Pending creation. The effective deadline is the earlier of the grant
    /// expiry and `timeout_origin + timeout_secs`.
    #[allow(clippy::too_many_arguments)]
    pub fn await_decision<T, S, C, Z, N>(
        &mut self,
        context: &ApprovalContext,
        pin: &OrgPin,
        crypto: &impl IdentityCrypto,
        signer: &S,
        transport: &mut T,
        clock: &C,
        sleeper: &mut Z,
        nonces: &mut N,
        timeout_origin: u64,
    ) -> Result<RemoteApprovalOutcome, ApprovalError>
    where
        T: ApprovalTransport,
        S: DeviceKeySigner,
        C: Clock,
        Z: Sleeper,
        N: PollNonceSource,
    {
        self.config.validate()?;
        context.validate(crypto)?;
        if pin.org_id() != &context.org_id {
            return Err(ApprovalError::OrgPinMismatch);
        }
        let (deadline, cause) = self.deadline(context, timeout_origin);
        let now = clock.now_unix();
        if now >= deadline {
            return Ok(RemoteApprovalOutcome::TimedOut {
                request_id: context.request_id,
                deadline,
                cause,
            });
        }

        let registration = RegistrationPayload::sign(context, signer, crypto)?;
        let registration_cbor = registration.to_cbor()?;
        transport.register(&self.config.endpoint, &registration_cbor)?;

        loop {
            let now = clock.now_unix();
            if now >= deadline {
                return Ok(RemoteApprovalOutcome::TimedOut {
                    request_id: context.request_id,
                    deadline,
                    cause,
                });
            }
            let poll_nonce = nonces.next_nonce();
            let poll = PollAuthPayload::sign(context.request_id, poll_nonce, now, signer)?;
            let poll_cbor = poll.to_cbor()?;

            let poll_result = transport.poll(&self.config.endpoint, &poll_cbor);
            let response_bytes = match poll_result {
                Ok(bytes) => bytes,
                Err(TransportError::Unavailable(_)) => {
                    self.sleep_until_next_poll(clock, sleeper, deadline);
                    continue;
                }
                Err(error) => return Err(ApprovalError::Transport(error)),
            };

            let now_after = clock.now_unix();
            if now_after >= deadline {
                return Ok(RemoteApprovalOutcome::TimedOut {
                    request_id: context.request_id,
                    deadline,
                    cause,
                });
            }

            let response = PollingResponse::from_cbor(&response_bytes)?;
            let (decision, certificate_wire, revocation_wire) = response.into_parts();
            let certificate = certificate_wire.verify(crypto, pin, now_after, context.org_id)?;
            let revocation = self
                .revocations
                .accept(revocation_wire, crypto, pin, now_after)?;
            if revocation.is_revoked(certificate.approver_key_id()) {
                return Err(ApprovalError::ApproverRevoked {
                    approver_key_id: *certificate.approver_key_id(),
                });
            }

            if let Some(decision) = decision {
                let approval = decision.verify(context, &certificate, crypto)?;
                return match approval.decision() {
                    DecisionValue::Approve => Ok(RemoteApprovalOutcome::Approved {
                        grant: ApprovalGrantBinding::from(context),
                        approval,
                        certificate,
                        revocation_version: revocation.version(),
                    }),
                    DecisionValue::Deny => Ok(RemoteApprovalOutcome::Denied {
                        approval,
                        certificate,
                        revocation_version: revocation.version(),
                    }),
                };
            }

            self.sleep_until_next_poll(clock, sleeper, deadline);
        }
    }

    fn sleep_until_next_poll<C: Clock, Z: Sleeper>(
        &self,
        clock: &C,
        sleeper: &mut Z,
        deadline: u64,
    ) {
        let now = clock.now_unix();
        if now >= deadline {
            return;
        }
        let remaining = deadline - now;
        let step = self.config.poll_interval_secs.min(remaining);
        sleeper.sleep_secs(step);
    }
}
