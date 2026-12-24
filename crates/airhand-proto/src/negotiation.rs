//! SESSION generation negotiation (PRD-2 section 8 compatibility policy).
//!
//! The scalar `version` on the wire is the minimum generation a party can
//! speak. New senders append `session_range: [min, max]` to `ControllerIntro`;
//! the host chooses the highest generation in the intersection and returns it
//! in `HostVerdict::selected_session_version`. A missing selected value means
//! the verdict scalar (the host's minimum generation).
//!
//! `SessionPolicy` is the local policy for one end. `SessionPolicy::release()`
//! is gated by the default-off `session2` build feature so the default build
//! stays on the SESSION 1 wire (PRD-2 section 8 release rule).

use crate::SESSION_VERSION;

/// SESSION 1 generation: scalar only, no range append.
pub const SESSION_1: u16 = 1;
/// SESSION 2 generation: capability protocol and range negotiation.
pub const SESSION_2: u16 = 2;

/// Local generation support and security floor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionPolicy {
    /// Minimum generation this side can speak (the wire scalar `version`).
    pub min: u16,
    /// Maximum generation this side can speak.
    pub max: u16,
    /// Local security floor; never negotiate below this value.
    pub floor: u16,
    /// Whether outgoing SESSION 2 append fields are enabled for this side.
    pub advertise_range: bool,
}

impl SessionPolicy {
    /// Builds a policy with explicit values.
    pub const fn new(min: u16, max: u16, floor: u16, advertise_range: bool) -> Self {
        Self {
            min,
            max,
            floor,
            advertise_range,
        }
    }

    /// Deployed SESSION 1 policy: scalar 1, no range or selection append.
    pub const fn legacy() -> Self {
        Self {
            min: SESSION_1,
            max: SESSION_1,
            floor: SESSION_1,
            advertise_range: false,
        }
    }

    /// Release policy for this build. The default build is SESSION 1 only;
    /// SESSION 2 wire requires the `session2` build flag.
    pub const fn release() -> Self {
        #[cfg(feature = "session2")]
        {
            Self {
                min: SESSION_VERSION,
                max: SESSION_VERSION,
                floor: SESSION_VERSION,
                advertise_range: true,
            }
        }
        #[cfg(not(feature = "session2"))]
        {
            Self {
                min: SESSION_VERSION,
                max: SESSION_VERSION,
                floor: SESSION_VERSION,
                advertise_range: false,
            }
        }
    }

    /// Wire `session_range` append value, or `None` when this side does not
    /// send the append (legacy SESSION 1 or a range-less sender).
    pub const fn range_wire(&self) -> Option<[u16; 2]> {
        if self.advertise_range {
            Some([self.min, self.max])
        } else {
            None
        }
    }

    /// Scalar minimum generation put on the wire.
    pub const fn scalar(&self) -> u16 {
        self.min
    }

    /// The legacy SESSION 1 host/controller path ignores appended fields and
    /// compares only the scalar generation.
    pub const fn is_legacy_session1(&self) -> bool {
        self.min == SESSION_1 && self.max == SESSION_1 && !self.advertise_range
    }
}

/// Local audit event for a controller-side negotiation rejection whose detail
/// stays local (never sent to the host).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionAuditEvent {
    /// The selected version was below the controller's local security floor.
    ControllerFloorExceeded { selected: u16, floor: u16 },
}

impl SessionAuditEvent {
    /// Audit event type name used by local audit records.
    pub const fn name(self) -> &'static str {
        match self {
            SessionAuditEvent::ControllerFloorExceeded { .. } => "session_floor_exceeded",
        }
    }
}

/// Why a generation negotiation failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionNegotiationError {
    /// `session_range` is inverted or the scalar is outside its own range.
    InvalidRange,
    /// The local policy itself is inverted (`min > max`).
    InvalidPolicy,
    /// The two sides share no supported generation.
    NoIntersection,
    /// Host floor is higher than the highest version in the intersection.
    HostFloorAboveSelection { selected: u16, floor: u16 },
    /// Controller floor is higher than the selected version.
    ControllerFloorExceeded { selected: u16, floor: u16 },
    /// Selected version is outside the controller's supported range.
    SelectedOutOfRange { selected: u16, min: u16, max: u16 },
    /// Selected version is below the host's minimum generation (verdict scalar).
    SelectedBelowScalar { selected: u16, scalar: u16 },
}

impl SessionNegotiationError {
    /// Local audit event to record, if this rejection is audit-only detail.
    pub const fn audit_event(self) -> Option<SessionAuditEvent> {
        match self {
            SessionNegotiationError::ControllerFloorExceeded { selected, floor } => {
                Some(SessionAuditEvent::ControllerFloorExceeded { selected, floor })
            }
            _ => None,
        }
    }
}

fn local_range(policy: SessionPolicy) -> Result<[u16; 2], SessionNegotiationError> {
    if policy.min > policy.max || policy.floor > policy.max {
        Err(SessionNegotiationError::InvalidPolicy)
    } else {
        Ok([policy.min, policy.max])
    }
}

/// Validates a peer's scalar and appended range and returns its effective range.
///
/// A missing range means the scalar generation alone: `[scalar, scalar]`.
pub fn validate_peer_range(
    scalar: u16,
    range: Option<[u16; 2]>,
) -> Result<[u16; 2], SessionNegotiationError> {
    match range {
        Some([min, max]) => {
            if min > max || scalar < min || scalar > max {
                Err(SessionNegotiationError::InvalidRange)
            } else {
                Ok([min, max])
            }
        }
        None => Ok([scalar, scalar]),
    }
}

/// Host-side selection for a controller intro.
///
/// The intro scalar may be outside the host range as long as the effective
/// ranges intersect. The highest intersected generation is selected, then
/// checked against the host security floor. A legacy SESSION 1 host ignores
/// appended fields and accepts only scalar generation 1.
pub fn host_select(
    policy: SessionPolicy,
    peer_scalar: u16,
    peer_range: Option<[u16; 2]>,
) -> Result<u16, SessionNegotiationError> {
    let host = local_range(policy)?;
    if policy.is_legacy_session1() {
        return if peer_scalar == SESSION_1 {
            Ok(SESSION_1)
        } else {
            Err(SessionNegotiationError::NoIntersection)
        };
    }
    let peer = validate_peer_range(peer_scalar, peer_range)?;
    let low = host[0].max(peer[0]);
    let high = host[1].min(peer[1]);
    if low > high {
        return Err(SessionNegotiationError::NoIntersection);
    }
    if high < policy.floor {
        return Err(SessionNegotiationError::HostFloorAboveSelection {
            selected: high,
            floor: policy.floor,
        });
    }
    Ok(high)
}

/// Controller-side validation of the host verdict.
///
/// A missing `selected_session_version` is treated as the verdict scalar.
/// The selected version must be inside the controller range, not below the
/// verdict scalar, and not below the controller security floor. A legacy
/// SESSION 1 controller ignores appended selection and compares scalars.
pub fn controller_accept(
    policy: SessionPolicy,
    verdict_scalar: u16,
    verdict_selected: Option<u16>,
) -> Result<u16, SessionNegotiationError> {
    let local = local_range(policy)?;
    if policy.is_legacy_session1() {
        return if verdict_scalar == policy.min {
            Ok(policy.min)
        } else {
            Err(SessionNegotiationError::SelectedOutOfRange {
                selected: verdict_scalar,
                min: local[0],
                max: local[1],
            })
        };
    }
    let selected = verdict_selected.unwrap_or(verdict_scalar);
    if selected < local[0] || selected > local[1] {
        return Err(SessionNegotiationError::SelectedOutOfRange {
            selected,
            min: local[0],
            max: local[1],
        });
    }
    if selected < verdict_scalar {
        return Err(SessionNegotiationError::SelectedBelowScalar {
            selected,
            scalar: verdict_scalar,
        });
    }
    if selected < policy.floor {
        return Err(SessionNegotiationError::ControllerFloorExceeded {
            selected,
            floor: policy.floor,
        });
    }
    Ok(selected)
}
