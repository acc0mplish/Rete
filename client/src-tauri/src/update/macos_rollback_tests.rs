use super::*;

fn schedule_failure() -> Result<(), String> {
    Err("injected scheduling failure".into())
}

#[test]
fn missing_backup_prevents_withdrawal() {
    let f = Fixture::new();
    let error = f.swap.install_fixture(|| {
        fs::remove_dir_all(&f.old).unwrap();
        schedule_failure()
    }, |step| {
        assert!(!matches!(step, Step::Withdraw | Step::Restore));
        Ok(())
    }).unwrap_err();
    assert!(error.contains("injected scheduling failure"));
    assert!(error.contains("unverified backup"));
    assert!(error.contains(f.old.to_str().unwrap()));
    assert_eq!(marker(&f.app), "new");
    assert!(!f.swap.staged().exists());
    assert!(!f.old.exists());
}

#[test]
fn replacement_backup_is_never_restored_or_deleted() {
    for late in [false, true] {
        let f = Fixture::new();
        let saved = f.root.path().join("saved.app");
        let replace = || {
            fs::rename(&f.old, &saved).unwrap();
            app(&f.old, "external");
        };
        let error = f.swap.install_fixture(|| {
            if !late {
                replace();
            }
            schedule_failure()
        }, |step| {
            assert_ne!(step, Step::Restore);
            if step == Step::Withdraw {
                assert!(late);
                replace();
            }
            Ok(())
        }).unwrap_err();
        assert!(error.contains("unverified backup") && error.contains("directory changed"));
        assert_eq!(marker(&f.app), "new");
        assert_eq!(marker(&saved), "previous");
        assert_eq!(marker(&f.old), "external");
        assert!(!f.swap.staged().exists());
    }
}

#[test]
fn failed_restore_republishes_verified_new_app_and_keeps_backup() {
    let f = Fixture::new();
    let error = f.swap.install_fixture(schedule_failure, |step| {
        if step == Step::Restore {
            assert_eq!(marker(&f.swap.staged()), "new");
            return Err(fault());
        }
        Ok(())
    }).unwrap_err();
    assert!(error.contains("injected scheduling failure"));
    assert!(error.contains("injected filesystem failure"));
    assert!(error.contains("promoted app put back"));
    assert!(error.contains(f.app.to_str().unwrap()));
    assert!(error.contains(f.old.to_str().unwrap()));
    assert_eq!(marker(&f.app), "new");
    assert_eq!(marker(&f.old), "previous");
    assert!(!f.swap.staged().exists());
}

#[test]
fn backup_lost_after_withdrawal_republishes_new_app() {
    let f = Fixture::new();
    let error = f.swap.install_fixture(schedule_failure, |step| {
        if step == Step::Restore {
            fs::remove_dir_all(&f.old)?;
        }
        Ok(())
    }).unwrap_err();
    assert!(error.contains("unverified backup"));
    assert!(error.contains("promoted app put back"));
    assert_eq!(marker(&f.app), "new");
    assert!(!f.old.exists());
}

#[test]
fn intervening_empty_destination_blocks_restore_and_put_back() {
    let f = Fixture::new();
    let error = f.swap.install_fixture(schedule_failure, |step| {
        if step == Step::Restore {
            fs::create_dir(&f.app)?;
        }
        Ok(())
    }).unwrap_err();
    assert!(error.contains("recovery failed") && error.contains("put-back failed"));
    assert!(error.contains(f.swap.staged().to_str().unwrap()));
    assert_eq!(fs::read_dir(&f.app).unwrap().count(), 0);
    assert_eq!(marker(&f.old), "previous");
    assert_eq!(marker(&f.swap.staged()), "new");
}

#[test]
fn failed_restore_never_publishes_replacement_staging() {
    let f = Fixture::new();
    let saved = f.root.path().join("saved.app");
    let error = f.swap.install_fixture(schedule_failure, |step| {
        if step == Step::Restore {
            fs::rename(f.swap.staged(), &saved)?;
            app(&f.swap.staged(), "external");
            return Err(fault());
        }
        Ok(())
    }).unwrap_err();
    assert!(error.contains("put-back failed") && error.contains("directory changed"));
    assert!(!f.app.exists());
    assert_eq!(marker(&saved), "new");
    assert_eq!(marker(&f.swap.staged()), "external");
    assert_eq!(marker(&f.old), "previous");
}
