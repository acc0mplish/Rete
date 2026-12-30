use super::*;

struct Fixture {
    root: tempfile::TempDir,
    app: PathBuf,
    swap: Swap,
    old: PathBuf,
}

fn app(path: &Path, marker: &str) {
    fs::create_dir(path).unwrap();
    fs::write(path.join("version"), marker).unwrap();
}

fn marker(path: &Path) -> String {
    fs::read_to_string(path.join("version")).unwrap()
}

fn fault() -> io::Error {
    io::Error::other("injected filesystem failure")
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("Rete.app");
        app(&target, "previous");
        let swap = Swap::new(&target, "test").unwrap();
        assert_eq!(swap.work.path, root.path().join(format!("{STAGED}test")));
        assert_eq!(swap.staged(), swap.work.path.join(format!("{STAGED}test.app")));
        app(&swap.staged(), "new");
        let old = swap.work.path.join(format!("{OLD}test.app"));
        Self { root, app: target, swap, old }
    }
}

#[test]
fn promotion_failure_restores_previous_app() {
    let f = Fixture::new();
    let error = f.swap.install_fixture(|| panic!("unexpected handoff"), |step| {
        if step == Step::Promote { Err(fault()) } else { Ok(()) }
    }).unwrap_err();
    assert!(error.contains("can't promote") && error.contains("previous app restored"));
    assert_eq!(marker(&f.app), "previous");
    assert!(!f.swap.work.path.exists());
}

#[test]
fn failed_restore_keeps_previous_app_and_reports_both_errors() {
    let f = Fixture::new();
    let error = f.swap.install_fixture(|| panic!("unexpected handoff"), |step| match step {
        Step::Promote => Err(fault()),
        Step::Restore => Err(io::Error::other("injected restoration failure")),
        _ => Ok(()),
    }).unwrap_err();
    assert!(error.contains("injected filesystem failure"));
    assert!(error.contains("injected restoration failure"));
    assert!(error.contains(f.old.to_str().unwrap()));
    assert!(!f.app.exists());
    assert_eq!(marker(&f.old), "previous");
    assert_eq!(marker(&f.swap.staged()), "new");
}

#[test]
fn scheduling_failure_restores_previous_app() {
    let f = Fixture::new();
    let error = f.swap.install_fixture(|| {
        assert_eq!(marker(&f.app), "new");
        Err("injected scheduling failure".into())
    }, |_| Ok(())).unwrap_err();
    assert!(error.contains("injected scheduling failure") && error.contains("previous app restored"));
    assert_eq!(marker(&f.app), "previous");
    assert!(!f.swap.work.path.exists());
}

#[test]
fn concurrent_replacement_during_handoff_is_preserved() {
    let f = Fixture::new();
    let displaced = f.root.path().join("displaced.app");
    let error = f.swap.install_fixture(|| {
        fs::rename(&f.app, &displaced).unwrap();
        app(&f.app, "external");
        Err("injected scheduling failure".into())
    }, |_| Ok(())).unwrap_err();
    assert!(error.contains("directory changed") && error.contains("recovery failed"));
    assert_eq!(marker(&f.app), "external");
    assert_eq!(marker(&displaced), "new");
    assert_eq!(marker(&f.old), "previous");
}

#[test]
fn promotion_and_restore_do_not_overwrite_an_empty_destination() {
    let f = Fixture::new();
    let error = f.swap.install_fixture(|| panic!("unexpected handoff"), |step| {
        if step == Step::Promote {
            fs::create_dir(&f.app)?;
        }
        Ok(())
    }).unwrap_err();
    assert!(error.contains("can't promote") && error.contains("recovery failed"));
    assert_eq!(fs::read_dir(&f.app).unwrap().count(), 0);
    assert_eq!(marker(&f.old), "previous");
}

#[test]
fn parent_replacement_aborts_without_touching_either_app() {
    let root = tempfile::tempdir().unwrap();
    let parent = root.path().join("Applications");
    let moved = root.path().join("Moved");
    fs::create_dir(&parent).unwrap();
    let target = parent.join("Rete.app");
    app(&target, "previous");
    let swap = Swap::new(&target, "test").unwrap();
    app(&swap.staged(), "new");
    let error = swap.install_fixture(|| panic!("unexpected handoff"), |step| {
        if step == Step::MoveOld {
            fs::rename(&parent, &moved)?;
            fs::create_dir(&parent)?;
            app(&target, "external");
        }
        Ok(())
    }).unwrap_err();
    assert!(error.contains("directory changed"));
    assert_eq!(marker(&target), "external");
    assert_eq!(marker(&moved.join("Rete.app")), "previous");
    assert_eq!(marker(&moved.join(format!("{STAGED}test/{STAGED}test.app"))), "new");
}

#[test]
fn existing_backup_and_workspace_are_never_claimed() {
    let f = Fixture::new();
    fs::create_dir(&f.old).unwrap();
    assert!(matches!(Swap::new(&f.app, "test"), Err(e) if e.kind() == io::ErrorKind::AlreadyExists));
    let error = f.swap.install_fixture(|| panic!("unexpected handoff"), |_| Ok(())).unwrap_err();
    assert!(error.contains("can't move the current app aside"));
    assert_eq!(marker(&f.app), "previous");
    assert_eq!(fs::read_dir(&f.old).unwrap().count(), 0);
}

#[test]
fn ordinary_cleanup_removes_only_the_current_transactions_backup() {
    let f = Fixture::new();
    let legacy = f.root.path().join(format!("{OLD}legacy.app"));
    app(&legacy, "older");
    let other = Swap::new(&f.app, "other").unwrap();
    let other_backup = other.work.path.join(format!("{OLD}other.app"));
    app(&other_backup, "other previous");
    f.swap.install_fixture(|| {
        assert_eq!(marker(&f.app), "new");
        assert_eq!(marker(&f.old), "previous");
        Ok(())
    }, |_| Ok(())).unwrap();
    assert_eq!(marker(&f.app), "new");
    assert_eq!(marker(&legacy), "older");
    assert_eq!(marker(&other_backup), "other previous");
    assert!(!f.swap.work.path.exists());
}

#[test]
fn replacement_at_original_path_before_swap_is_preserved() {
    let f = Fixture::new();
    let moved = f.root.path().join("moved.app");
    fs::rename(&f.app, &moved).unwrap();
    app(&f.app, "external");
    let error = f.swap.install_fixture(|| panic!("unexpected handoff"), |_| Ok(())).unwrap_err();
    assert!(error.contains("directory changed"));
    assert_eq!(marker(&f.app), "external");
    assert_eq!(marker(&moved), "previous");
    assert!(!f.old.exists());
}

#[test]
fn successful_handoff_with_external_replacement_retains_backup() {
    let f = Fixture::new();
    let displaced = f.root.path().join("displaced.app");
    f.swap.install_fixture(|| {
        fs::rename(&f.app, &displaced).unwrap();
        app(&f.app, "external");
        Ok(())
    }, |_| Ok(())).unwrap();
    assert_eq!(marker(&f.app), "external");
    assert_eq!(marker(&displaced), "new");
    assert_eq!(marker(&f.old), "previous");
}

#[path = "macos_rollback_tests.rs"]
mod macos_rollback_tests;


#[path = "macos_verified_tests.rs"]
mod macos_verified_tests;

#[path = "macos_republish_tests.rs"]
mod macos_republish_tests;
