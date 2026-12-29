use super::restore_review::*;
use super::*;
use rete_proto::session::DisplayInfo;

fn layout(width: u32, height: u32, position: ExtensionPosition) -> ExtensionLayout {
    ExtensionLayout {
        size: ExtensionResolution { width, height },
        position,
    }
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
                sessions: HashSet::from([1, 2]),
                ..Wanted::default()
            };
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

            w.leave(departed, now);
            assert_eq!(w.sessions, HashSet::from([remaining]));
            assert_eq!(w.idle_since, None);
            assert_eq!(w.extension(departed, true, now), ExtensionState::Off);
            assert_eq!(w.extension(remaining, true, now), expected_state);
            assert_eq!(w.extension_layout, Some(shared_layout));
            assert_eq!(w.placement_pending, placement_pending);

            w.leave(departed, now);
            w.set_extension(departed, true, Some(other_layout), now);
            assert_eq!(w.orient_extension(departed, true, now), None);
            assert!(!w.position_extension(departed, ExtensionPosition::Right, now));
            w.set_extension(departed, false, None, now);
            assert_eq!(w.extension(departed, true, now), ExtensionState::Off);
            assert_eq!(w.extension(remaining, true, now), expected_state);
            assert_eq!(w.extension_layout, Some(shared_layout));
            assert_eq!(w.placement_pending, placement_pending);
        }
    }
}

fn physical() -> DisplayInfo {
    DisplayInfo {
        index: 0,
        name: "synthetic-panel".into(),
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
        primary: true,
    }
}

fn previous_physical() -> DisplayInfo {
    DisplayInfo {
        x: 200,
        ..physical()
    }
}

pub(super) fn shared() -> (Wanted, Instant, RestoreBaseline, LayoutProof) {
    let now = Instant::now();
    let mut w = Wanted {
        running: true,
        usable: true,
        ..Wanted::default()
    };
    let extension = layout(1080, 1920, ExtensionPosition::Left);
    let current = LayoutProof {
        generation: 19,
        extension,
        physical: vec![physical()],
    };
    for id in [1, 2] {
        w.join_session(id);
        w.set_extension(id, true, Some(extension), now);
    }
    assert!(w.finish_placement(extension));
    for id in [1, 2] {
        assert_eq!(w.extension(id, true, now), ExtensionState::On);
    }
    let expected = LayoutProof {
        physical: current.physical.clone(),
        ..current
    };
    let baseline = w
        .restore_baseline(expected, vec![previous_physical()])
        .unwrap();
    (w, now, baseline, current)
}

#[test]
fn restore_review_requires_a_fresh_last_owner_for_both_departures() {
    use Departure::*;
    for (first, last) in [(1, 2), (2, 1)] {
        for (first_cause, last_cause) in
            [(NormalExit, LostConnection), (LostConnection, NormalExit)]
        {
            for refresh in [false, true] {
                let (mut w, now, baseline, current) = shared();
                let first_ticket = w.restore_ticket(first).unwrap();
                let last_ticket = w.restore_ticket(last).unwrap();
                assert_eq!(
                    w.review_departure(
                        first,
                        first_cause,
                        now,
                        &first_ticket,
                        &baseline,
                        Some(&current)
                    ),
                    Err(RestoreReason::ActiveSession)
                );
                assert_eq!(w.extension(last, true, now), ExtensionState::On);
                assert_eq!(w.extension_layout, Some(current.extension));
                let last_ticket = if refresh {
                    w.restore_ticket(last).unwrap()
                } else {
                    last_ticket
                };
                let result = w.review_departure(
                    last,
                    last_cause,
                    now,
                    &last_ticket,
                    &baseline,
                    Some(&current),
                );
                if refresh {
                    assert_eq!(
                        result,
                        Ok(SyntheticRestore {
                            departure: last_cause,
                            remove_extension: current.extension,
                            restore_physical: vec![previous_physical()],
                        })
                    );
                    assert_eq!(
                        w.review_departure(
                            last,
                            last_cause,
                            now,
                            &last_ticket,
                            &baseline,
                            Some(&current)
                        ),
                        Err(RestoreReason::StaleOwnership)
                    );
                } else {
                    assert_eq!(result, Err(RestoreReason::StaleOwnership));
                }
                assert!(w.sessions.is_empty());
            }
        }
    }
}
