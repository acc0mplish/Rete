use super::*;
use super::super::macos_verified::fixture_check;

#[test]
fn replaced_during_verification_never_becomes_verified() {
    let f = Fixture::new();
    let staged = f.swap.staged();
    let saved = staged.with_extension("saved");
    let result = f.swap.verify_fixture(|path, expected| {
        fixture_check(path, expected)?;
        fs::rename(path, path.with_extension("saved")).unwrap();
        app(path, "external");
        Ok(())
    });
    assert!(matches!(result, Err(e) if e.contains("directory changed")));
    f.swap.remove_empty_work();
    assert_eq!(marker(&saved), "new");
    assert_eq!(marker(&staged), "external");
    assert_eq!(marker(&f.app), "previous");
    assert!(!f.old.exists());
}

#[test]
fn failed_verification_preserves_replacement_and_original() {
    let f = Fixture::new();
    let result = f.swap.verify_fixture(|path, _| {
        fs::rename(path, path.with_extension("saved")).unwrap();
        app(path, "external");
        Err("signature rejected".into())
    });
    assert!(matches!(result, Err(e) if e == "signature rejected"));
    f.swap.remove_empty_work();
    assert_eq!(marker(&f.swap.staged()), "external");
    assert_eq!(marker(&f.app), "previous");
    assert!(!f.old.exists());
}

#[test]
fn replacement_after_checks_blocks_backup_even_with_matching_version() {
    let f = Fixture::new();
    let verified = f.swap.verify_fixture(fixture_check).unwrap();
    let staged = f.swap.staged();
    let saved = staged.with_extension("saved");
    fs::rename(&staged, &saved).unwrap();
    app(&staged, "new");
    let replacement = identity(&staged).unwrap();
    let error = verified.install(|| panic!("unexpected restart")).unwrap_err();
    assert!(error.contains("can't move the current app aside"));
    assert!(error.contains("directory changed"));
    assert_eq!(identity(&staged).unwrap(), replacement);
    assert_eq!(marker(&saved), "new");
    assert_eq!(marker(&f.app), "previous");
    assert!(!f.old.exists());
}

#[test]
fn replacement_before_promotion_survives_restoration() {
    let f = Fixture::new();
    let staged = f.swap.staged();
    let saved = staged.with_extension("saved");
    let error = f.swap.install_fixture(|| panic!("unexpected restart"), |step| {
        if step == Step::Promote {
            fs::rename(&staged, &saved)?;
            app(&staged, "external");
        }
        Ok(())
    }).unwrap_err();
    assert!(error.contains("directory changed") && error.contains("previous app restored"));
    assert_eq!(marker(&saved), "new");
    assert_eq!(marker(&staged), "external");
    assert_eq!(marker(&f.app), "previous");
}

#[test]
fn promoted_in_place_change_blocks_restart_and_never_gets_put_back() {
    for fail_restore in [false, true] {
        let f = Fixture::new();
        let error = f.swap.install_fixture(|| panic!("unexpected restart"), |step| {
            if step == Step::Promote {
                fs::write(f.swap.staged().join("version"), "changed")?;
            }
            if fail_restore && step == Step::Restore {
                return Err(fault());
            }
            Ok(())
        }).unwrap_err();
        assert!(error.contains("invalid fixture"));
        if fail_restore {
            assert!(error.contains("recovery failed"));
            assert!(!f.app.exists());
            assert_eq!(marker(&f.old), "previous");
            assert_eq!(marker(&f.swap.staged()), "changed");
        } else {
            assert!(error.contains("previous app restored"));
            assert_eq!(marker(&f.app), "previous");
        }
    }
}

#[test]
fn public_path_replacement_during_final_check_prevents_restart() {
    let f = Fixture::new();
    let verified = f.swap.verify_fixture(|path, expected| {
        fixture_check(path, expected)?;
        if path.ends_with("Rete.app") {
            fs::rename(path, path.with_extension("saved")).unwrap();
            app(path, "external");
        }
        Ok(())
    }).unwrap();
    let error = verified.install(|| panic!("unexpected restart")).unwrap_err();
    assert!(error.contains("directory changed"));
    assert_eq!(marker(&f.app), "external");
    assert_eq!(marker(&f.app.with_extension("saved")), "new");
    assert_eq!(marker(&f.old), "previous");
}

#[test]
fn handoff_sees_exact_directory_verified_in_staging() {
    let f = Fixture::new();
    let id = identity(&f.swap.staged()).unwrap();
    let verified = f.swap.verify_fixture(fixture_check).unwrap();
    verified.install(|| {
        assert_eq!(identity(&f.app).unwrap(), id);
        assert_eq!(marker(&f.old), "previous");
        Ok(())
    }).unwrap();
    assert_eq!(identity(&f.app).unwrap(), id);
    assert!(!f.swap.work.path.exists());
}
