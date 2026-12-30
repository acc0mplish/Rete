// The publisher must release the hub lock before a blocker is dropped.
pub(in crate::host::virtual_display) struct SaverProtection<B, P: Fn(bool, bool)> {
    blocker: Option<B>,
    publish: P,
}

impl<B, P: Fn(bool, bool)> SaverProtection<B, P> {
    pub(in crate::host::virtual_display) fn new(publish: P) -> Self {
        Self {
            blocker: None,
            publish,
        }
    }

    pub(in crate::host::virtual_display) fn transition<E>(
        &mut self,
        active: bool,
        screen_only: bool,
        start: impl FnOnce() -> Result<B, E>,
        check: impl Fn(&B) -> Result<(), E>,
        refresh: impl FnOnce() -> Result<(), E>,
    ) -> Result<(), E> {
        if !active {
            (self.publish)(false, false);
        }
        if !screen_only {
            if let Some(blocker) = &self.blocker {
                check(blocker)?;
            } else {
                self.blocker = Some(start()?);
            }
        }
        if active {
            refresh()?;
            if !screen_only && let Some(blocker) = &self.blocker {
                check(blocker)?;
            }
            (self.publish)(true, screen_only);
        }
        if screen_only {
            self.blocker = None;
        }
        Ok(())
    }
}

impl<B, P: Fn(bool, bool)> Drop for SaverProtection<B, P> {
    fn drop(&mut self) {
        // Includes failed refresh, hook failure, and normal saver shutdown.
        (self.publish)(false, false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    struct Hooks<'a>(&'a RefCell<Vec<&'static str>>);

    impl Drop for Hooks<'_> {
        fn drop(&mut self) {
            self.0.borrow_mut().push("unblock");
        }
    }

    #[test]
    fn screen_only_and_exit_revoke_before_unblock_and_on_follows_cover() {
        let log = RefCell::new(Vec::new());
        let mut guard = SaverProtection::new(|active, screen_only| {
            log.borrow_mut().push(match (active, screen_only) {
                (false, _) => "inactive",
                (true, true) => "screen",
                (true, false) => "on",
            });
        });
        let start = || {
            log.borrow_mut().push("block");
            Ok::<_, ()>(Hooks(&log))
        };
        let refresh = || {
            log.borrow_mut().push("cover");
            Ok(())
        };
        for screen_only in [false, true, false] {
            guard
                .transition(true, screen_only, start, |_| Ok(()), refresh)
                .unwrap();
        }
        drop(guard);
        assert_eq!(
            *log.borrow(),
            [
                "block", "cover", "on", "cover", "screen", "unblock",
                "block", "cover", "on", "inactive", "unblock"
            ]
        );
    }

    #[test]
    fn refresh_failure_revokes_before_drop_without_confirming_on() {
        let log = RefCell::new(Vec::new());
        let mut guard = SaverProtection::new(|active, _| {
            log.borrow_mut().push(if active { "on" } else { "inactive" });
        });
        let result = guard.transition(true, false, || Ok(Hooks(&log)), |_| Ok(()), || Err(()));
        assert!(result.is_err());
        drop(guard);
        assert_eq!(*log.borrow(), ["inactive", "unblock"]);
    }
}
