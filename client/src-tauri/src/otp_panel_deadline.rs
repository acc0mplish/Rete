use super::{Phase, STATE, SystemTime, UNIX_EPOCH, now};
use std::time::Instant;

pub(in super::super) fn remaining_ns(token: u64) -> Option<u64> {
    let mut state = STATE.lock().ok()?;
    let panel = state.matching(token)?;
    panel.checked(&now, |panel| {
        if !matches!(panel.phase, Phase::Ready(_)) {
            return None;
        }
        let (validity, previous) = panel.validity?;
        let wall = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
        if wall.as_secs() < previous {
            return None;
        }
        let remaining = validity.remaining(wall, Instant::now())?;
        remaining.as_nanos().try_into().ok()
    })?
}

#[cfg(test)]
mod tests {
    use super::super::Validity;
    use std::time::{Duration, Instant};

    #[test]
    fn deadline_uses_fractional_phase_and_subtracts_work_time() {
        let start = Instant::now();
        let tick = start + Duration::from_millis(9_750);
        let validity = Validity::new(80, start);
        assert_eq!(
            validity.remaining(Duration::from_millis(89_100), tick),
            Some(Duration::from_millis(250))
        );
        assert_eq!(
            validity.remaining(Duration::from_nanos(89_999_999_999), tick),
            Some(Duration::from_nanos(1))
        );
        assert_eq!(validity.remaining(Duration::from_secs(90), tick), None);
        assert_eq!(
            validity.remaining(Duration::from_secs(89), start + Duration::from_secs(10)),
            None
        );
    }
}
