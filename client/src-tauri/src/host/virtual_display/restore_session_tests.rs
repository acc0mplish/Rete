use super::*;

fn layout(width: u32, height: u32, position: ExtensionPosition) -> ExtensionLayout {
    ExtensionLayout {
        size: ExtensionResolution { width, height },
        position,
    }
}

pub(super) fn starting_extension() -> (Wanted, restore_guard::Owner, ExtensionLayout, Instant) {
    let now = Instant::now();
    let mut w = Wanted {
        running: true,
        usable: true,
        ..Wanted::default()
    };
    let owner = w.join_session(1);
    let extension = layout(1080, 1920, ExtensionPosition::Left);
    w.set_extension(1, true, Some(extension), now);
    assert_eq!(w.extension(1, true, now), ExtensionState::Starting);
    (w, owner, extension, now)
}

#[test]
fn normal_exit_releases_the_last_placed_extension() {
    let (mut w, owner, extension, now) = starting_extension();
    assert!(w.finish_placement(extension));
    assert_eq!(w.extension(1, true, now), ExtensionState::On);
    let generation = w.restore_generation;

    assert_eq!(w.depart(owner, now), Some(false));
    assert!(w.sessions.is_empty());
    assert!(!w.owns(owner));
    assert_eq!(w.extension(1, true, now), ExtensionState::Off);
    assert!(w.extension_departed);
    assert!(w.restore_generation > generation);
    assert_eq!(w.idle_since, Some(now));
    assert!(!w.sessions(now + SESSION_LINGER));
}

#[test]
fn lost_connection_releases_the_last_pending_extension_and_keeps_reconnect_grace() {
    let (mut w, owner, extension, now) = starting_extension();
    assert!(w.placement_pending);

    assert_eq!(w.depart(owner, now), Some(false));
    assert!(w.sessions.is_empty());
    assert!(!w.owns(owner));
    assert_eq!(w.extension(1, true, now), ExtensionState::Off);
    assert!(w.extension_departed);
    assert_eq!(w.extension_layout, Some(extension));
    assert_eq!(w.idle_since, Some(now));
    let reconnect_at = now + Duration::from_secs(1);
    assert!(w.sessions(reconnect_at));
    assert_eq!(w.depart(owner, reconnect_at), None);
    assert_eq!(w.idle_since, Some(now));
    assert!(!w.sessions(now + SESSION_LINGER));
}

#[test]
fn delayed_release_after_same_session_reissue_leaves_the_new_extension_intact() {
    let (mut w, first, extension, now) = starting_extension();
    assert!(w.finish_placement(extension));
    assert_eq!(w.extension(1, true, now), ExtensionState::On);
    assert_eq!(w.depart(first, now), Some(false));
    let abandoned_generation = w.restore_generation;

    let replacement = w.join_session(1);
    w.set_extension(1, true, Some(extension), now);
    assert!(w.finish_placement(extension));
    assert_eq!(w.extension(1, true, now), ExtensionState::On);
    let replacement_generation = w.restore_generation;
    assert!(replacement_generation > abandoned_generation);

    assert_eq!(w.depart(first, now), None);
    assert!(!w.owns(first));
    assert!(w.owns(replacement));
    assert_eq!(w.sessions, HashSet::from([1]));
    assert_eq!(w.restore_generation, replacement_generation);
    assert_eq!(w.extension(1, true, now), ExtensionState::On);
    assert_eq!(w.extension_layout, Some(extension));
    assert!(!w.placement_pending);
    assert_eq!(w.idle_since, None);

    assert_eq!(w.depart(replacement, now), Some(false));
    assert!(w.sessions.is_empty());
    assert!(!w.extending());
    assert_eq!(w.idle_since, Some(now));
}

#[test]
fn layout_change_invalidates_previous_generation_but_keeps_departure_valid() {
    let (mut w, owner, original, now) = starting_extension();
    assert!(w.finish_placement(original));
    assert_eq!(w.extension(1, true, now), ExtensionState::On);
    let original_generation = w.restore_generation;
    let moved = layout(1080, 1920, ExtensionPosition::Right);

    assert!(w.position_extension(1, moved.position, now));
    assert!(w.restore_generation > original_generation);
    assert!(!w.finish_placement(original));
    assert_eq!(w.extension(1, true, now), ExtensionState::Starting);
    assert!(w.finish_placement(moved));
    assert_eq!(w.extension(1, true, now), ExtensionState::On);
    assert!(w.owns(owner));

    assert_eq!(w.depart(owner, now), Some(false));
    assert!(w.sessions.is_empty());
    assert!(!w.extending());
    assert!(w.extension_departed);
    assert_eq!(w.extension_layout, Some(moved));
    assert!(!w.placement_pending);
}

#[test]
fn departure_preserves_the_remaining_sessions_extension() {
    let now = Instant::now();
    let shared_layout = layout(1080, 1920, ExtensionPosition::Left);
    let other_layout = layout(1920, 1080, ExtensionPosition::Right);

    for (departed, remaining) in [(1, 2), (2, 1)] {
        for placement_pending in [true, false] {
            let mut w = Wanted {
                running: true,
                usable: true,
                ..Wanted::default()
            };
            let first = w.join_session(1);
            let second = w.join_session(2);
            let owner = if departed == 1 { first } else { second };
            w.set_extension(1, true, Some(shared_layout), now);
            w.set_extension(2, true, Some(shared_layout), now);
            assert!(w.placement_pending);
            let expected_state = if placement_pending {
                ExtensionState::Starting
            } else {
                // Simulate completed placement without notifying the global display watcher.
                w.placement_pending = false;
                ExtensionState::On
            };
            assert_eq!(w.extension(1, true, now), expected_state);
            assert_eq!(w.extension(2, true, now), expected_state);

            assert_eq!(w.depart(owner, now), Some(true));
            assert_eq!(w.sessions, HashSet::from([remaining]));
            assert_eq!(w.idle_since, None);
            assert_eq!(w.extension(departed, true, now), ExtensionState::Off);
            assert_eq!(w.extension(remaining, true, now), expected_state);
            assert_eq!(w.extension_layout, Some(shared_layout));
            assert_eq!(w.placement_pending, placement_pending);

            assert_eq!(w.depart(owner, now), None);
            w.set_extension(departed, true, Some(other_layout), now);
            assert_eq!(w.orient_extension(departed, true, now), None);
            assert!(!w.position_extension(departed, ExtensionPosition::Right, now));
            w.set_extension(departed, false, None, now);
            assert_eq!(w.extension(departed, true, now), ExtensionState::Off);
            assert_eq!(w.extension(remaining, true, now), expected_state);
            assert_eq!(w.extension_layout, Some(shared_layout));
            assert_eq!(w.placement_pending, placement_pending);
            assert!(!w.extension_departed);
            let remaining_owner = if remaining == 1 { first } else { second };
            assert_eq!(w.depart(remaining_owner, now), Some(false));
            assert!(w.sessions.is_empty());
            assert!(w.extension_departed);
        }
    }
}

#[test]
fn desktop_reconfiguration_requires_current_exclusive_authority() {
    let (mut w, owner, _, now) = starting_extension();
    let mut desktops = HashSet::from([1]);
    assert_eq!(w.desktop_authority(&desktops, now), None);
    w.release_requests(1);
    assert_eq!(w.desktop_authority(&desktops, now), Some(owner));
    desktops.clear();
    assert_eq!(w.desktop_authority(&desktops, now), None);
    desktops.insert(1);
    let second = w.join_session(2);
    assert_eq!(w.desktop_authority(&desktops, now), None);
    desktops.insert(2);
    assert_eq!(w.desktop_authority(&desktops, now), None);
    assert!(w.depart(second, now).is_some());
    desktops.remove(&2);
    let replacement = w.join_session(1);
    assert_ne!(replacement, owner);
    assert_eq!(w.desktop_authority(&desktops, now), Some(replacement));
    w.holders.insert(1);
    assert_eq!(w.desktop_authority(&desktops, now), None);
    w.holders.clear();
    w.stopping = true;
    assert_eq!(w.desktop_authority(&desktops, now), None);
    w.stopping = false;
    w.set_usable(false);
    assert_eq!(w.desktop_authority(&desktops, now), None);
}
