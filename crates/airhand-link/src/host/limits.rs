//! 被控端进程内的限速（PRD-1 3장 P7 rate limit 계수표의 신규 호스트 행）。
//!
//! * 페어링 키：상대 공개키 해시마다 슬라이딩 60초에 10회. 넘으면 5분 거부.
//!   판정 시점에 정상 상대와 IK 재생을 구분할 수 없으므로 면제가 없고, 거부된 시도도 계수한다.
//!   전역 페어링 잠금([`super::pairing::MAX_FAILURES`])과는 별개다.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::Duration;

use airhand_proto::handshake::PublicKey;
use sha2::{Digest, Sha256};
use tokio::time::Instant;

/// 페어링 키의 슬라이딩 윈도
pub const PAIRING_KEY_WINDOW: Duration = Duration::from_secs(60);
/// 페어링 키의 윈도 안 상한
pub const PAIRING_KEY_LIMIT: usize = 10;
/// 상한을 넘은 뒤 거부하는 시간
pub const PAIRING_KEY_REJECT: Duration = Duration::from_secs(5 * 60);

/// 이 수보다 많은 키가 쌓이면 오래된 항목을 정리한다
const MAX_TRACKED_KEYS: usize = 4096;

#[derive(Default)]
struct KeyHits {
    /// 윈도 안의 시도 시각 (거부된 시도도 포함)
    hits: VecDeque<Instant>,
    /// 이 시각까지 거부한다
    blocked_until: Option<Instant>,
}

/// 被控端一个进程一份的限速状态（桌面版和 Android 各自在自己的 `Gate` 里持有一份）
#[derive(Default)]
pub struct HostLimits {
    pairing_keys: Mutex<HashMap<[u8; 32], KeyHits>>,
}

impl HostLimits {
    pub fn new() -> Self {
        Self::default()
    }

    /// 페어링 키：상대 공개키의 SHA-256 해시
    pub fn pairing_key(peer: &PublicKey) -> [u8; 32] {
        Sha256::digest(peer).into()
    }

    /// 记一次握手尝试，返回这次是否放行。
    /// 先计数再判断：被拒绝的尝试也计入滑动窗；超过 [`PAIRING_KEY_LIMIT`] 时从这一刻起拒绝
    /// [`PAIRING_KEY_REJECT`]。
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_key_limits_are_frozen() {
        assert_eq!(PAIRING_KEY_LIMIT, 10);
        assert_eq!(PAIRING_KEY_WINDOW, Duration::from_secs(60));
        assert_eq!(PAIRING_KEY_REJECT, Duration::from_secs(5 * 60));
    }

    /// 60초 안에 10회까지 허용; 11번째는 거부하고 5분 잠근다; 다른 공개키는 영향을 받지 않는다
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

        // 第 11 次（在 60 秒内）拒绝，并锁 5 分钟
        assert!(!limits.admit_handshake(&peer));
        tokio::time::advance(PAIRING_KEY_REJECT - Duration::from_secs(1)).await;
        // 锁还要 1 秒，窗口里早先的 10 次早已滑出也不能放行
        assert!(!limits.admit_handshake(&peer));
        tokio::time::advance(Duration::from_secs(1)).await;
        assert!(limits.admit_handshake(&peer));
    }

    /// 滑动窗口：刚好过了 60 秒，最早的那次滑出窗口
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

    /// 被拒绝的尝试也计入窗口：锁过期前攒下的拒绝仍会重新触发上锁
    #[tokio::test]
    async fn rejected_attempts_are_counted() {
        tokio::time::pause();
        let limits = HostLimits::new();
        let peer = [5u8; 32];
        for _ in 0..PAIRING_KEY_LIMIT {
            assert!(limits.admit_handshake(&peer));
        }
        assert!(!limits.admit_handshake(&peer));
        // 锁还剩 50 秒时连续打 10 次（都被拒），每次都计数
        tokio::time::advance(PAIRING_KEY_REJECT - Duration::from_secs(50)).await;
        for _ in 0..PAIRING_KEY_LIMIT {
            assert!(!limits.admit_handshake(&peer));
        }
        // 原锁已过期，但最近 60 秒的 10 次拒绝还在窗口里，这次就是第 11 次
        tokio::time::advance(Duration::from_secs(50)).await;
        assert!(!limits.admit_handshake(&peer));
    }
}
