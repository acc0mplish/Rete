use super::{Plan, Uncertain, Viable, restore_local};

#[test]
fn lost_driver_revokes_on_and_retries_even_when_unusable() {
    use super::super::{isolation_lost, recovery_pending, revoke_isolation};
    use super::super::super::{PrivacyPolicy, PrivacyState, Wanted, privacy_status};
    use std::time::Instant;

    let lost = "virtual display lost during privacy mode";
    let unavailable = "virtual display driver unavailable during privacy mode";
    for (enabled, usable, expected) in [
        (None, false, unavailable),
        (Some(false), false, unavailable),
        (Some(false), true, lost),
        (None, true, lost),
    ] {
        let mut plan = Plan::new(true);
        let now = Instant::now();
        let mut w = Wanted {
            policy: PrivacyPolicy::Manual,
            running: true,
            usable: true,
            on: true,
            #[cfg(target_os = "macos")]
            curtain: true,
            ..Default::default()
        };
        w.sessions.insert(1);
        w.holders.insert(1);
        assert!(!isolation_lost(&plan, w.privacy(now), Some(true)));
        assert!(isolation_lost(&plan, w.privacy(now), enabled));
        revoke_isolation(&mut w, usable);
        assert!(!w.on && !w.privacy(now));
        assert_eq!(w.usable, usable);
        let status = privacy_status(&w, now);
        assert_ne!(status.state, PrivacyState::On);
        assert_eq!(status.detail.as_deref(), Some(expected));
        let mut marker = true;
        for layout in [Uncertain, Viable] {
            assert!(recovery_pending(&plan, w.privacy(now)));
            assert!(marker);
            restore_local(
                &mut plan,
                || Ok::<_, &str>(layout),
                None::<fn() -> Result<(), &'static str>>,
                || panic!("unexpected layout write"),
                || marker = false,
            ).unwrap();
        }
        assert!(!marker && !plan.isolated && !w.on);
        w.set_usable(true);
        assert_eq!(w.failed.as_deref(), Some(expected));
        #[cfg(any(windows, target_os = "macos"))]
        {
            w.set_privacy(1, true, now);
            assert!(w.privacy(now));
            assert!(w.failed.is_none());
            assert!(privacy_status(&w, now).detail.is_none());
        }
    }
}
