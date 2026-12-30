use std::cell::RefCell;

use super::windows_observation::observe;
use super::{Done, UpdateProblem};

#[test]
fn missing_handle_calls_no_closures() {
    let result = observe::<Box<u8>>(
        None,
        |_| panic!("wait called without a handle"),
        |_| panic!("exit read without a handle"),
        |_| panic!("close called without a handle"),
    );

    assert!(matches!(result, Err(UpdateProblem::Install { .. })));
}

#[test]
fn failed_wait_closes_once_without_reading_exit() {
    let handle = Box::new(0_u8);
    let identity = &*handle as *const u8;
    let calls = RefCell::new(Vec::new());
    let result = observe(
        Some(handle),
        |handle| {
            assert!(std::ptr::eq(&**handle, identity));
            calls.borrow_mut().push("wait");
            false
        },
        |_| panic!("exit read after failed wait"),
        |handle| {
            assert!(std::ptr::eq(&*handle, identity));
            calls.borrow_mut().push("close");
        },
    );

    assert_eq!(calls.into_inner(), ["wait", "close"]);
    assert!(matches!(result, Err(UpdateProblem::Install { .. })));
}

fn observe_after_signal(exit_code: Option<u32>) -> Result<Done, UpdateProblem> {
    let handle = Box::new(0_u8);
    let identity = &*handle as *const u8;
    let calls = RefCell::new(Vec::new());
    let result = observe(
        Some(handle),
        |handle| {
            assert!(std::ptr::eq(&**handle, identity));
            calls.borrow_mut().push("wait");
            true
        },
        |handle| {
            assert!(std::ptr::eq(&**handle, identity));
            calls.borrow_mut().push("exit");
            exit_code
        },
        |handle| {
            assert!(std::ptr::eq(&*handle, identity));
            calls.borrow_mut().push("close");
        },
    );

    assert_eq!(calls.into_inner(), ["wait", "exit", "close"]);
    result
}

#[test]
fn missing_exit_code_is_install_error() {
    assert!(matches!(
        observe_after_signal(None),
        Err(UpdateProblem::Install { .. })
    ));
}

#[test]
fn zero_exit_code_confirms_installer_exited() {
    assert!(matches!(
        observe_after_signal(Some(0)),
        Ok(Done::InstallerExited)
    ));
}

#[test]
fn elevation_required_exit_code_is_declined() {
    assert!(matches!(
        observe_after_signal(Some(740)),
        Err(UpdateProblem::Declined)
    ));
}

#[test]
fn still_active_and_unknown_exit_codes_remain_numeric_install_errors() {
    for code in [259, u32::MAX] {
        assert!(
            matches!(
                observe_after_signal(Some(code)),
                Err(UpdateProblem::Install { detail })
                    if detail
                        .split(|ch: char| !ch.is_ascii_digit())
                        .any(|token| token.parse::<u32>() == Ok(code))
            ),
            "exit code {code} must be preserved as an install error"
        );
    }
}
