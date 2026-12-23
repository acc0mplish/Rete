//! Host-process rate limits (PRD-1 section 3 P7 count table, new host rows).
//!
//! * Pairing key: per peer public-key hash, sliding 60 seconds, 10 attempts. Over the limit:
//!   reject for 5 minutes. At decision time a normal peer and an IK replay cannot be told
//!   apart, so there are no exemptions and rejected attempts count too. Separate from the
//!   global pairing failure lock ([`super::pairing::MAX_FAILURES`]).
//! * Unconfirmed handshakes: host-wide concurrent cap of 8, acquired at handshake start and
//!   released when the controller confirms (or the handshake/session ends).

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use airhand_proto::handshake::PublicKey;
use sha2::{Digest, Sha256};
use tokio::time::Instant;

/// Sliding window for pairing-key attempts.
pub const PAIRING_KEY_WINDOW: Duration = Duration::from_secs(60);
/// Maximum attempts per pairing key inside the window.
pub const PAIRING_KEY_LIMIT: usize = 10;
/// Rejection period after the limit is exceeded.
pub const PAIRING_KEY_REJECT: Duration = Duration::from_secs(5 * 60);
/// Host-wide concurrent unconfirmed handshake limit.
pub const MAX_UNCONFIRMED_HANDSHAKES: usize = 8;

/// Prune stale keys once the map grows past this.
const MAX_TRACKED_KEYS: usize = 4096;

#[derive(Default)]
struct KeyHits {
    /// Attempt timestamps inside the window (rejected attempts included).
    hits: VecDeque<Instant>,
    /// Reject until this instant.
    blocked_until: Option<Instant>,
}

/// One instance per host process (desktop and Android each hold one in their `Gate`).
#[derive(Default)]
pub struct HostLimits {
    pairing_keys: Mutex<HashMap<[u8; 32], KeyHits>>,
    /// Number of unconfirmed (pre-Confirm) handshakes in flight.
    unconfirmed: AtomicUsize,
}

impl HostLimits {
    pub fn new() -> Self {
        Self::default()
    }

    /// Reserve one unconfirmed handshake slot at handshake start. `None` when
    /// [`MAX_UNCONFIRMED_HANDSHAKES`] are already in flight, meaning reject.
    /// The returned guard releases the slot when dropped (on Confirm or when the handshake/session ends).
    pub fn begin_unconfirmed(self: &Arc<Self>) -> Option<UnconfirmedSlot> {
        let before = self.unconfirmed.fetch_add(1, Ordering::AcqRel);
        if before >= MAX_UNCONFIRMED_HANDSHAKES {
            self.unconfirmed.fetch_sub(1, Ordering::AcqRel);
            return None;
        }
        Some(UnconfirmedSlot(self.clone()))
    }

    /// Number of unconfirmed handshakes in flight right now.
    pub fn unconfirmed(&self) -> usize {
        self.unconfirmed.load(Ordering::Acquire)
    }

    /// Pairing key: SHA-256 hash of the peer public key.
    pub fn pairing_key(peer: &PublicKey) -> [u8; 32] {
        Sha256::digest(peer).into()
    }

    /// Count one handshake attempt and return whether it is allowed.
    /// The attempt is recorded before the check (rejected attempts count toward the window);
    /// once the window holds more than [`PAIRING_KEY_LIMIT`], reject for [`PAIRING_KEY_REJECT`].
    pub fn admit_handshake(&self, peer: &PublicKey) -> bool {
        let now = Instant::now();
        let key = Self::pairing_key(peer);
        let mut keys = self.pairing_keys.lock().unwrap_or_else(|e| e.into_inner());
        if keys.len() > MAX_TRACKED_KEYS {
            keys.retain(|_, k| {
                while k
                    .hits
                    .front()
                    .is_some_and(|t| now.duration_since(*t) >= PAIRING_KEY_WINDOW)
                {
                    k.hits.pop_front();
                }
                !k.hits.is_empty() || k.blocked_until.is_some_and(|until| now < until)
            });
        }
        let entry = keys.entry(key).or_default();
        while entry
            .hits
            .front()
            .is_some_and(|t| now.duration_since(*t) >= PAIRING_KEY_WINDOW)
        {
            entry.hits.pop_front();
        }
        entry.hits.push_back(now);
        if entry.blocked_until.is_some_and(|until| now < until) {
            return false;
        }
        entry.blocked_until = None;
        if entry.hits.len() > PAIRING_KEY_LIMIT {
            entry.blocked_until = Some(now + PAIRING_KEY_REJECT);
            return false;
        }
        true
    }
}

/// A reserved unconfirmed-handshake slot; releases on drop.
pub struct UnconfirmedSlot(Arc<HostLimits>);

impl Drop for UnconfirmedSlot {
    fn drop(&mut self) {
        self.0.unconfirmed.fetch_sub(1, Ordering::AcqRel);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_rate_limit_values_are_frozen() {
        assert_eq!(PAIRING_KEY_LIMIT, 10);
        assert_eq!(PAIRING_KEY_WINDOW, Duration::from_secs(60));
        assert_eq!(PAIRING_KEY_REJECT, Duration::from_secs(5 * 60));
        assert_eq!(MAX_UNCONFIRMED_HANDSHAKES, 8);
    }

    /// Up to 10 attempts in 60 seconds pass; the 11th is rejected and locked for 5 minutes.
    /// Other public keys are unaffected.
    #[tokio::test]
    async fn pairing_key_allows_ten_in_a_minute_then_rejects_five_minutes() {
        tokio::time::pause();
        let limits = HostLimits::new();
        let peer = [1u8; 32];
        let other = [2u8; 32];
        for _ in 0..PAIRING_KEY_LIMIT {
            assert!(limits.admit_handshake(&peer));
        }
        assert!(limits.admit_handshake(&other), "keys are independent");

        // 11th attempt (inside 60 seconds): rejected and locked for 5 minutes.
        assert!(!limits.admit_handshake(&peer));
        tokio::time::advance(PAIRING_KEY_REJECT - Duration::from_secs(1)).await;
        // One second left on the lock; earlier hits slid out of the window but this still fails.
        assert!(!limits.admit_handshake(&peer));
        tokio::time::advance(Duration::from_secs(1)).await;
        assert!(limits.admit_handshake(&peer));
    }

    /// Sliding window: after exactly 60 seconds the oldest attempt slides out.
    #[tokio::test]
    async fn pairing_key_window_slides() {
        tokio::time::pause();
        let limits = HostLimits::new();
        let peer = [3u8; 32];
        for _ in 0..PAIRING_KEY_LIMIT {
            assert!(limits.admit_handshake(&peer));
        }
        tokio::time::advance(PAIRING_KEY_WINDOW - Duration::from_secs(1)).await;
        assert!(!limits.admit_handshake(&peer), "still 11 in the window");

        let peer2 = [4u8; 32];
        for _ in 0..PAIRING_KEY_LIMIT {
            assert!(limits.admit_handshake(&peer2));
        }
        tokio::time::advance(PAIRING_KEY_WINDOW).await;
        assert!(limits.admit_handshake(&peer2), "the old hits slid out");
    }

    /// Rejected attempts are counted: rejected retries near lock expiry re-trigger the lock.
    #[tokio::test]
    async fn rejected_attempts_are_counted() {
        tokio::time::pause();
        let limits = HostLimits::new();
        let peer = [5u8; 32];
        for _ in 0..PAIRING_KEY_LIMIT {
            assert!(limits.admit_handshake(&peer));
        }
        assert!(!limits.admit_handshake(&peer));
        // 50 seconds before the lock expires, hammer 10 more attempts (all rejected, all counted).
        tokio::time::advance(PAIRING_KEY_REJECT - Duration::from_secs(50)).await;
        for _ in 0..PAIRING_KEY_LIMIT {
            assert!(!limits.admit_handshake(&peer));
        }
        // The original lock expired, but the 10 rejected attempts are still in the window.
        tokio::time::advance(Duration::from_secs(50)).await;
        assert!(!limits.admit_handshake(&peer));
    }

    /// Unconfirmed handshakes are capped at 8 host-wide; releasing a slot lets the next in.
    #[test]
    fn unconfirmed_handshakes_cap_and_release_on_drop() {
        let limits = Arc::new(HostLimits::new());
        let mut held: Vec<_> = (0..MAX_UNCONFIRMED_HANDSHAKES)
            .map(|_| limits.begin_unconfirmed().expect("under the cap"))
            .collect();
        assert_eq!(limits.unconfirmed(), MAX_UNCONFIRMED_HANDSHAKES);
        assert!(limits.begin_unconfirmed().is_none());
        assert_eq!(limits.unconfirmed(), MAX_UNCONFIRMED_HANDSHAKES);
        held.pop();
        let extra = limits.begin_unconfirmed().expect("a slot was released");
        assert_eq!(limits.unconfirmed(), MAX_UNCONFIRMED_HANDSHAKES);
        drop(held);
        assert_eq!(limits.unconfirmed(), 1);
        drop(extra);
        assert_eq!(limits.unconfirmed(), 0);
    }
}
