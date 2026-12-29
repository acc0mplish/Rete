use ring::digest;
use std::time::{Duration, Instant};

const MAX_ALIAS_LEN: usize = 48;
const DISPLAY_WINDOW: Duration = Duration::from_secs(10);
const TOTP_PERIOD: u64 = 30;

pub(super) fn profile(bundle: &str, alias: &[u8]) -> Option<[u8; 16]> {
    if bundle.trim().is_empty()
        || !(1..=MAX_ALIAS_LEN).contains(&alias.len())
        || !alias
            .iter()
            .all(|&byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    {
        return None;
    }

    let mut context = digest::Context::new(&digest::SHA256);
    context.update(&(bundle.len() as u64).to_be_bytes());
    context.update(bundle.as_bytes());
    context.update(&(alias.len() as u64).to_be_bytes());
    context.update(alias);
    let hash = context.finish();

    let mut key = [0u8; 16];
    key.copy_from_slice(&hash.as_ref()[..16]);
    key.iter().any(|&byte| byte != 0).then_some(key)
}

#[derive(Clone, Copy)]
pub(super) struct Validity {
    started_unix: u64,
    started_tick: Instant,
}

impl Validity {
    pub(super) fn new(unix_seconds: u64, tick: Instant) -> Self {
        Self {
            started_unix: unix_seconds,
            started_tick: tick,
        }
    }

    #[cfg(rete_managed_otp_policy)]
    pub(super) fn remaining(&self, wall: Duration, tick: Instant) -> Option<Duration> {
        if !self.current(wall.as_secs(), tick) {
            return None;
        }
        let window = DISPLAY_WINDOW.checked_sub(tick.checked_duration_since(self.started_tick)?)?;
        let phase = Duration::from_secs(TOTP_PERIOD - wall.as_secs() % TOTP_PERIOD)
            .checked_sub(Duration::from_nanos(wall.subsec_nanos().into()))?;
        Some(window.min(phase))
    }

    pub(super) fn current(&self, unix_seconds: u64, tick: Instant) -> bool {
        let Some(elapsed) = tick.checked_duration_since(self.started_tick) else {
            return false;
        };
        elapsed < DISPLAY_WINDOW
            && unix_seconds >= self.started_unix
            && unix_seconds / TOTP_PERIOD == self.started_unix / TOTP_PERIOD
    }
}

#[cfg(test)]
#[path = "otp_panel_engine_tests.rs"]
mod tests;
