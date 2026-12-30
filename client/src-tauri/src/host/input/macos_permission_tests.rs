use super::admit;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Event {
    Key,
    Button,
    Wheel,
    Text,
    ReleaseAll,
}

#[test]
fn permission_admission_rechecks_and_never_replays() {
    let mut seen = Vec::new();
    let mut checks = 0;
    let mut denials = 0;
    let mixed = [Event::Key, Event::Button, Event::Wheel, Event::Text];
    for (allowed, batch) in [
        (false, mixed.as_slice()),
        (true, &[Event::Key][..]),
        (false, mixed.as_slice()),
        (false, &[Event::ReleaseAll][..]),
        (true, &[Event::Button][..]),
        (true, &[Event::ReleaseAll][..]),
    ] {
        admit(
            &mut seen,
            batch,
            || {
                checks += 1;
                allowed
            },
            |seen, batch| seen.extend_from_slice(batch),
            |_| denials += 1,
        );
    }
    assert_eq!(checks, 6);
    assert_eq!(denials, 3);
    assert_eq!(seen, [Event::Key, Event::Button, Event::ReleaseAll]);
}
