use super::{Fixture, Step, fs, identity, marker};

fn fail_with_invalid_backup(f: &Fixture, change_staged: bool) -> String {
    let staged = f.swap.staged();
    let original = identity(&f.app).unwrap();
    let incoming = identity(&staged).unwrap();
    let error = f.swap.install_fixture(|| {
        assert_eq!(identity(&f.app).unwrap(), incoming);
        assert_eq!(marker(&f.app), "new");
        Err("injected scheduling failure".into())
    }, |step| {
        if step == Step::Restore {
            assert!(!f.app.try_exists()?);
            assert_eq!(marker(&staged), "new");
            assert_eq!(marker(&f.old), "previous");
            if change_staged {
                fs::write(staged.join("version"), "changed new")?;
            }
            fs::write(f.old.join("version"), "changed previous")?;
            assert_eq!(identity(&staged)?, incoming);
            assert_eq!(identity(&f.old)?, original);
        }
        Ok(())
    }).unwrap_err();

    assert!(error.starts_with("injected scheduling failure"), "{error}");
    assert!(error.contains("recovery failed"), "{error}");
    assert!(error.contains("invalid backup fixture"), "{error}");
    assert!(!error.contains("previous app restored"), "{error}");
    assert_eq!(identity(&f.old).unwrap(), original);
    assert_eq!(marker(&f.old), "changed previous");
    error
}

#[test]
fn restore_rejects_in_place_changes_to_both_candidates_after_schedule_failure() {
    let f = Fixture::new();
    let staged = f.swap.staged();
    let incoming = identity(&staged).unwrap();
    let error = fail_with_invalid_backup(&f, true);

    assert!(!error.contains("put back"), "{error}");
    assert!(error.contains("put-back failed"), "{error}");
    assert!(error.contains("invalid fixture"), "{error}");
    assert!(error.contains(f.old.to_str().unwrap()), "{error}");
    assert!(error.contains(staged.to_str().unwrap()), "{error}");
    assert!(!f.app.try_exists().unwrap());
    assert_eq!(identity(&staged).unwrap(), incoming);
    assert_eq!(marker(&staged), "changed new");
}

#[test]
fn restore_republishes_valid_new_app_when_backup_changes_in_place() {
    let f = Fixture::new();
    let incoming = identity(&f.swap.staged()).unwrap();
    let error = fail_with_invalid_backup(&f, false);

    assert!(error.contains("promoted app put back"), "{error}");
    assert_eq!(identity(&f.app).unwrap(), incoming);
    assert_eq!(marker(&f.app), "new");
    assert!(!f.swap.staged().try_exists().unwrap());
}
