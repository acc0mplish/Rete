use std::cell::Cell;
use std::future::{Future, poll_fn};
use std::task::{Context, Poll, Waker};

use super::{RequestOwner, VideoAction, retire, video_action};
use super::super::selection::{Lookup, Selection};

#[test]
fn invalidation_rejects_requests_bound_to_the_old_owner() {
    let mut selection = Selection::new();
    let catalog = RequestOwner::new(true, selection.owner());
    assert!(catalog.can_choose(selection.owner()));
    assert!(!catalog.owns(selection.owner()));
    let old = *selection.offer(|id| id).unwrap();
    selection.select(old, ());
    let pending = RequestOwner::new(true, selection.owner());
    assert!(pending.can_choose(selection.owner()));
    assert!(pending.owns(selection.owner()));
    assert!(!RequestOwner::new(false, selection.owner()).owns(selection.owner()));

    selection.invalidate();
    assert!(!pending.can_choose(selection.owner()));
    assert!(!pending.owns(selection.owner()));
    let replacement = *selection.offer(|id| id).unwrap();
    selection.select(replacement, ());
    assert!(!pending.can_choose(selection.owner()));
    assert!(!pending.owns(selection.owner()));
    assert!(!catalog.can_choose(selection.owner()));
    assert!(RequestOwner::new(true, selection.owner()).owns(selection.owner()));
}

#[test]
fn same_selection_keeps_its_owner_until_explicit_invalidation() {
    let mut selection = Selection::new();
    let current = *selection.offer(|id| id).unwrap();
    selection.select(current, "Editor");
    let owner = selection.owner();
    let pending = RequestOwner::new(true, owner);
    assert!(matches!(selection.lookup(current, true),
        Lookup::Current(window) if *window == "Editor"));
    assert!(pending.can_choose(selection.owner()));
    assert!(pending.owns(selection.owner()));
    assert!(!RequestOwner::new(true, None).owns(selection.owner()));
    assert_eq!(selection.owner(), owner);
    assert_eq!(selection.invalidate(), Some("Editor"));
    assert!(!pending.owns(selection.owner()));
}

#[test]
fn retirement_revokes_input_before_waiting_for_the_last_frame() {
    let mut selection = Selection::new();
    let id = *selection.offer(|id| id).unwrap();
    selection.select(id, false);
    let revoked = &Cell::new(false);
    let last_frame = &Cell::new(None);
    let finish_video = &Cell::new(false);
    let mut stop = std::pin::pin!(retire(
        selection.invalidate(),
        |selected| {
            *selected = true;
            revoked.set(true);
        },
        |selected| poll_fn(move |_| {
            assert!(selected && revoked.get());
            if finish_video.get() {
                last_frame.set(Some(u32::MAX));
                Poll::Ready(())
            } else {
                Poll::Pending
            }
        }),
    ));
    assert_eq!(selection.owner(), None);
    let cx = &mut Context::from_waker(Waker::noop());
    assert_eq!(stop.as_mut().poll(cx), Poll::Pending);
    assert!(revoked.get());
    assert_eq!(last_frame.get(), None);
    finish_video.set(true);
    assert_eq!(stop.as_mut().poll(cx), Poll::Ready(()));
    assert_eq!(last_frame.get(), Some(u32::MAX));
}

#[test]
fn paused_settings_never_start_a_replacement_pipeline() {
    assert_eq!(video_action(true, true), VideoAction::Suspend);
    assert_eq!(video_action(true, false), VideoAction::Suspend);
    assert_eq!(video_action(false, false), VideoAction::Start);
    assert_eq!(video_action(false, true), VideoAction::Update);
}
