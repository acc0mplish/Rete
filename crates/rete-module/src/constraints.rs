//! Constraint type and merge algebra (PRD-1 section 6).
//!
//! Constraints are carried by [`crate::decision::Decision::Allow`] and are
//! composed across layers, both judgment sides and dependency modules:
//!
//! * `read_only` merges with logical OR.
//! * `expires_at` merges with the minimum instant (`None` means no expiry).
//! * `subsession_limit` merges with the minimum value.
//!
//! Module code follows the injected constraints and never re-reads policy
//! (principle P3).

/// Unix timestamp in seconds.
pub type Timestamp = u64;

/// Constraints injected into module code by the decision engine.
///
/// `subsession_limit` starts at [`Constraints::UNBOUNDED_SUBSESSION_LIMIT`].
/// A caller may lower it to the manifest's `max_subsessions` cap, and later
/// merges can only lower it further.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Constraints {
    /// Module runs read-only with the meaning declared by its manifest.
    pub read_only: bool,
    /// Optional absolute expiry instant for a `time_limited` policy action.
    pub expires_at: Option<Timestamp>,
    /// Maximum concurrent subsessions; lower values are stricter.
    pub subsession_limit: u8,
}

impl Constraints {
    /// Neutral subsession limit used when no cap is applied.
    pub const UNBOUNDED_SUBSESSION_LIMIT: u8 = u8::MAX;

    /// Returns the unconstrained allow value (no read-only, no expiry, no cap).
    pub const fn unconstrained() -> Self {
        Self {
            read_only: false,
            expires_at: None,
            subsession_limit: Self::UNBOUNDED_SUBSESSION_LIMIT,
        }
    }

    /// Returns constraints with `read_only` set.
    pub const fn read_only() -> Self {
        Self {
            read_only: true,
            ..Self::unconstrained()
        }
    }

    /// Returns constraints that expire at `expires_at`.
    pub const fn time_limited(expires_at: Timestamp) -> Self {
        Self {
            read_only: false,
            expires_at: Some(expires_at),
            subsession_limit: Self::UNBOUNDED_SUBSESSION_LIMIT,
        }
    }

    /// Returns these constraints with a stricter subsession cap.
    pub const fn with_subsession_limit(mut self, limit: u8) -> Self {
        self.subsession_limit = limit;
        self
    }

    /// Returns `true` when a policy restriction is active.
    pub const fn has_policy_limit(self) -> bool {
        self.read_only || self.expires_at.is_some()
    }

    /// Merges two constraints with the frozen algebra.
    ///
    /// `read_only` is OR, `expires_at` is the minimum (`None` is infinity) and
    /// `subsession_limit` is the minimum.
    pub const fn merge(self, other: Self) -> Self {
        let expires_at = match (self.expires_at, other.expires_at) {
            (Some(left), Some(right)) => Some(if left < right { left } else { right }),
            (Some(left), None) => Some(left),
            (None, Some(right)) => Some(right),
            (None, None) => None,
        };
        let subsession_limit = if self.subsession_limit < other.subsession_limit {
            self.subsession_limit
        } else {
            other.subsession_limit
        };
        Self {
            read_only: self.read_only || other.read_only,
            expires_at,
            subsession_limit,
        }
    }

    /// Merges an iterator of constraints from left to right.
    pub fn merge_all<I: IntoIterator<Item = Self>>(items: I) -> Self {
        items.into_iter().fold(Self::unconstrained(), Self::merge)
    }
}
