use super::{Lookup, Selection, checked_catalog};

#[test]
fn denied_listing_stays_locked_until_a_fresh_enumeration() {
    let mut reads = [false, true, true].into_iter();
    let mut unlocked = || reads.next().unwrap();
    let first = unlocked().then_some(vec![1]);
    assert_eq!(checked_catalog(first, &mut unlocked), None);
    let retry = unlocked().then_some(vec![2]);
    assert_eq!(checked_catalog(retry, &mut unlocked), Some(vec![2]));
    assert_eq!(checked_catalog(Some(vec![3]), || false), None);
    assert_eq!(checked_catalog(Some(Vec::<u32>::new()), || true), Some(vec![]));
}

#[derive(Debug)]
struct Window {
    id: u32,
    native_id: u32,
    title: &'static str,
}

#[derive(Debug, Default, PartialEq, Eq)]
struct Pending {
    inputs: Vec<&'static str>,
    frames: Vec<&'static str>,
}

fn offer(selection: &mut Selection<Window, Pending>, native_id: u32) -> u32 {
    selection.offer(|id| Window { id, native_id, title: "Same name" }).unwrap().id
}

#[test]
fn closed_window_id_cannot_resolve_to_same_name_replacement() {
    let mut selection = Selection::new();
    let old = offer(&mut selection, 11);
    let another = offer(&mut selection, 12);
    assert!(matches!(selection.lookup(old, true), Lookup::Offered(w) if w.native_id == 11));
    selection.select(old, Pending::default());
    assert!(matches!(selection.lookup(another, true), Lookup::Missing));

    drop(selection.invalidate());
    assert!(matches!(selection.lookup(old, true), Lookup::Missing));

    let replacement = offer(&mut selection, 21);
    assert_ne!(replacement, old);
    assert!(matches!(selection.lookup(old, true), Lookup::Missing));
    assert!(matches!(selection.lookup(0, true), Lookup::Missing));
    assert!(matches!(selection.lookup(replacement, true),
        Lookup::Offered(w) if w.native_id == 21 && w.title == "Same name"));
}

#[test]
fn lock_and_close_detach_pending_data_and_require_a_fresh_selection() {
    for locked in [false, true] {
        let mut selection = Selection::new();
        let old = offer(&mut selection, 11);
        assert!(matches!(selection.lookup(old, false), Lookup::Locked));
        selection.select(old, Pending::default());
        let pending = selection.active_mut().unwrap();
        pending.inputs.push("old-input");
        pending.frames.push("old-frame");
        assert!(matches!(selection.lookup(old, true),
            Lookup::Current(pending) if pending.frames == ["old-frame"]));
        if locked {
            assert!(matches!(selection.lookup(old, false), Lookup::Locked));
        }

        let retired = selection.invalidate().unwrap();
        assert_eq!(retired.inputs, ["old-input"]);
        assert_eq!(retired.frames, ["old-frame"]);
        assert!(selection.active().is_none());
        assert!(selection.invalidate().is_none());
        assert!(matches!(selection.lookup(old, true), Lookup::Missing));

        let new = offer(&mut selection, 11);
        assert_ne!(new, old);
        assert!(matches!(selection.lookup(old, true), Lookup::Missing));
        selection.select(new, Pending::default());
        selection.active_mut().unwrap().frames.push("new-frame");
        assert!(matches!(selection.lookup(new, true),
            Lookup::Current(pending) if pending.inputs.is_empty() && pending.frames == ["new-frame"]));
    }
}
