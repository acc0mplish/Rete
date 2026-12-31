use super::{permits_control_change, permits_new_input};
use std::cell::Cell;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Status {
    Active,
    Inactive,
    Locked,
    Closed,
    Minimized,
    Failed,
}

#[test]
fn only_a_ready_active_target_permits_new_input() {
    for status in [
        Status::Active,
        Status::Inactive,
        Status::Locked,
        Status::Closed,
        Status::Minimized,
        Status::Failed,
    ] {
        for ready in [false, true] {
            assert_eq!(
                permits_new_input(|| status == Status::Active, || ready),
                status == Status::Active && ready,
            );
        }
    }
}

#[test]
fn retirement_during_state_probe_denies_dispatch() {
    let ready = Cell::new(true);
    assert!(permits_new_input(|| true, || ready.get()));
    assert!(!permits_new_input(
        || {
            ready.set(false);
            true
        },
        || ready.get(),
    ));
}

#[test]
fn prepared_text_is_denied_after_owner_switch() {
    let selected = 1;
    let owner = Cell::new(selected);
    let permitted = || permits_new_input(|| owner.get() == selected, || true);
    assert!(permitted());
    owner.set(2);
    assert!(!permitted());
}

#[test]
fn second_wheel_axis_is_denied_after_focus_loss() {
    let status = Cell::new(Status::Active);
    let permitted = || permits_new_input(|| status.get() == Status::Active, || true);
    assert!(permitted());
    status.set(Status::Inactive);
    assert!(!permitted());
}

#[test]
fn denied_press_still_allows_release_without_probing_target() {
    assert!(!permits_control_change(true, || permits_new_input(
        || false,
        || false,
    )));
    assert!(permits_control_change(false, || panic!(
        "release must bypass the live target check"
    )));
}

#[test]
fn close_during_readiness_probe_denies_an_already_active_target() {
    let status = Cell::new(Status::Active);
    let permitted = || permits_new_input(
        || status.get() == Status::Active,
        || {
            status.set(Status::Closed);
            true
        },
    );
    assert!(!permitted());
}

#[test]
fn lock_during_readiness_probe_denies_an_already_ready_target() {
    let status = Cell::new(Status::Active);
    let permitted = || permits_new_input(
        || status.get() == Status::Active,
        || {
            status.set(Status::Locked);
            true
        },
    );
    assert!(!permitted());
}

#[test]
fn same_title_replacement_during_readiness_probe_denies_stale_frames() {
    let target = Cell::new(("Editor", 1u32));
    let selected = ("Editor", 1u32);
    let old_frames_ready = true;
    let permitted = || permits_new_input(
        || target.get() == selected,
        || {
            target.set(("Editor", 2));
            old_frames_ready
        },
    );
    assert!(!permitted());
    assert_eq!(target.get(), ("Editor", 2));
}

#[test]
fn steady_ready_target_stays_permitted_after_the_second_probe() {
    let status = Cell::new(Status::Active);
    let permitted = || permits_new_input(
        || status.get() == Status::Active,
        || true,
    );
    assert!(permitted());
    assert!(permitted());
}
