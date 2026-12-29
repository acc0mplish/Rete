use super::*;
use crate::host::virtual_display::restore_session_tests::shared;
use rete_proto::handshake::ExtensionPosition;

#[test]
fn restore_review_preserves_local_changes_and_distinguishes_missing_driver() {
    for cause in [Departure::NormalExit, Departure::LostConnection] {
        for change in ["physical", "generation", "host-layout", "unknown", "driver"] {
            let (mut w, now, baseline, mut current) = shared();
            w.leave(1, now);
            match change {
                "physical" => current.physical[0].x = -1920,
                "generation" => current.generation += 1,
                "host-layout" => {
                    assert!(w.position_extension(2, ExtensionPosition::Right, now));
                    assert!(w.finish_placement(w.extension_layout.unwrap()));
                    w.extension(2, true, now);
                }
                "driver" => w.set_usable(false),
                "unknown" => {}
                _ => unreachable!(),
            }
            let ticket = w.restore_ticket(2).unwrap();
            let observed = (change != "unknown").then_some(&current);
            let reason = if change == "driver" {
                RestoreReason::DriverMissing
            } else {
                RestoreReason::LayoutChanged
            };
            assert_eq!(
                w.review_departure(2, cause, now, &ticket, &baseline, observed),
                Err(reason)
            );
            assert!(w.sessions.is_empty());
        }
    }
}

#[test]
fn restore_review_rejects_a_fresh_ticket_for_a_recreated_layout() {
    let (mut w, now, baseline, current) = shared();
    w.leave(1, now);
    w.leave(2, now);
    w.join_session(2);
    w.set_extension(2, true, Some(current.extension), now);
    assert!(w.finish_placement(current.extension));
    w.extension(2, true, now);
    let fresh = w.restore_ticket(2).unwrap();
    assert_eq!(
        w.review_departure(
            2,
            Departure::LostConnection,
            now,
            &fresh,
            &baseline,
            Some(&current)
        ),
        Err(RestoreReason::LayoutChanged)
    );
}

#[test]
fn delayed_departure_cannot_remove_reconnected_owner() {
    let (mut w, now, baseline, current) = shared();
    let old = w.restore_ticket(2).unwrap();
    w.leave(2, now);
    w.join_session(2);
    w.set_extension(2, true, Some(current.extension), now);
    w.extension(2, true, now);
    w.leave(1, now);
    let replacement = w.restore_ticket(2).unwrap();
    assert_eq!(
        w.review_departure(
            2,
            Departure::LostConnection,
            now,
            &old,
            &baseline,
            Some(&current)
        ),
        Err(RestoreReason::StaleOwnership)
    );
    assert!(w.sessions.contains(&2));
    assert!(w.restore_ticket(2).is_some());
    assert_eq!(w.extension_layout, Some(current.extension));
    assert!(
        w.review_departure(
            2,
            Departure::NormalExit,
            now,
            &replacement,
            &baseline,
            Some(&current)
        )
        .is_ok()
    );
    assert!(w.sessions.is_empty());
}
