use super::{change, release_all};
use std::collections::HashSet;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
enum Control {
    Key(u8),
    Button(u8),
}

use Control::{Button, Key};

#[test]
fn refused_press_emits_no_release_after_same_title_replacement() {
    let selected = (1, "Editor");
    let replacement = (2, "Editor");
    let key = Key(65);
    let mut held = HashSet::new();
    let mut attempts = Vec::new();

    change(&mut held, key, true, || {
        attempts.push((selected.0, key, true));
        false
    });
    if selected.0 != replacement.0 {
        release_all(&mut held, |control| {
            attempts.push((replacement.0, control, false));
            true
        });
    }

    assert_eq!(attempts, [(1, key, true)]);
    assert!(held.is_empty());
}

#[test]
fn failed_repeat_preserves_press_for_focus_loss_cleanup() {
    let key = Key(65);
    let mut held = HashSet::new();
    let mut attempts = Vec::new();

    change(&mut held, key, true, || {
        attempts.push((key, true));
        true
    });
    change(&mut held, key, true, || {
        attempts.push((key, true));
        false
    });
    assert_eq!(held, HashSet::from([key]));

    // Focus loss calls cleanup instead of sending another press.
    release_all(&mut held, |control| {
        attempts.push((control, false));
        true
    });

    assert_eq!(attempts, [(key, true), (key, true), (key, false)]);
    assert!(held.is_empty());
}

#[test]
fn failed_up_stays_owned_until_cleanup_accepts_it() {
    let button = Button(1);
    let mut held = HashSet::new();
    let mut releases = Vec::new();

    change(&mut held, button, true, || true);
    change(&mut held, button, false, || {
        releases.push(button);
        false
    });
    assert_eq!(releases, [button]);
    assert_eq!(held, HashSet::from([button]));

    release_all(&mut held, |control| {
        releases.push(control);
        true
    });
    assert_eq!(releases, [button, button]);
    assert!(held.is_empty());
}

#[test]
fn accepted_up_clears_ownership_and_later_up_is_suppressed() {
    let button = Button(1);
    let mut held = HashSet::new();
    let mut releases = Vec::new();

    change(&mut held, button, true, || true);
    change(&mut held, button, false, || {
        releases.push(button);
        true
    });
    assert!(held.is_empty());

    change(&mut held, button, false, || panic!("unowned button released"));
    release_all(&mut held, |_| panic!("released button cleaned up again"));
    assert_eq!(releases, [button]);
}

#[test]
fn mixed_cleanup_retries_only_the_failed_release() {
    let failed = Key(65);
    let accepted = [Key(66), Button(1)];
    let controls = [failed, accepted[0], accepted[1]];
    let mut held = HashSet::new();
    for control in controls {
        change(&mut held, control, true, || true);
    }

    let mut first_attempts = Vec::new();
    release_all(&mut held, |control| {
        first_attempts.push(control);
        control != failed
    });
    assert_eq!(first_attempts.len(), controls.len());
    assert_eq!(
        first_attempts.into_iter().collect::<HashSet<_>>(),
        HashSet::from(controls)
    );
    assert_eq!(held, HashSet::from([failed]));

    let mut second_attempts = Vec::new();
    release_all(&mut held, |control| {
        second_attempts.push(control);
        true
    });
    assert_eq!(second_attempts, [failed]);
    assert!(held.is_empty());

    release_all(&mut held, |_| panic!("successful release was repeated"));
}
