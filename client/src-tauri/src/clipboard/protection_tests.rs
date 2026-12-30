use super::*;
use std::cell::Cell;

use rete_proto::session::PrivacyState;
use tokio::sync::watch;

use super::image::while_current;

#[tokio::test]
async fn new_local_or_remote_copy_cancels_a_stalled_image() {
    for local in [false, true] {
        let (tx, mut changed) = watch::channel(());
        let current = Cell::new(true);
        let (start, started) = tokio::sync::oneshot::channel();
        let read = async {
            start.send(()).unwrap();
            std::future::pending::<Option<Vec<u8>>>().await
        };
        let cancel = async {
            started.await.unwrap();
            if local {
                current.set(false);
            } else {
                tx.send_replace(());
            }
        };
        let (result, ()) = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            tokio::join!(while_current(read, &mut changed, || current.get()), cancel)
        })
        .await
        .unwrap();
        assert!(result.is_none());
    }
}

type PrivacyWatch = watch::Receiver<(PrivacyState, u64)>;

fn guarded(privacy: &PrivacyWatch) -> ClipSync {
    let epoch = privacy.borrow().1;
    let privacy = privacy.clone();
    ClipSync::guarded(Arc::new(move || {
        privacy.has_changed().is_ok() && *privacy.borrow() == (PrivacyState::On, epoch)
    }))
}

fn enqueue(session: &ClipSync, writer: &ClipboardWriter, text: &str) -> bool {
    session.enqueue(writer, Write::Text(text.into()))
}

fn drain(writer: &ClipboardWriter, expected: &[&str]) {
    let mut seen = Vec::new();
    writer.drain(|update| {
        let Write::Text(text) = &update.value else {
            panic!("expected text");
        };
        seen.push(text.clone());
        Some(hash(text))
    });
    assert!(
        seen.iter().map(String::as_str).eq(expected.iter().copied()),
        "{seen:?}"
    );
    assert!(!writer.busy());
}

#[test]
fn clipboard_protection_rejects_non_on_and_closed_provider() {
    let writer = ClipboardWriter::default();
    let (state, privacy) = watch::channel((PrivacyState::On, 0));
    for (epoch, mode) in [
        PrivacyState::Unavailable,
        PrivacyState::NotAllowed,
        PrivacyState::Off,
        PrivacyState::Starting,
        PrivacyState::Failed,
        PrivacyState::ScreenOnly,
        PrivacyState::Unknown(255),
    ]
    .into_iter()
    .enumerate()
    {
        state.send_replace((mode, epoch as u64));
        let mut session = guarded(&privacy);
        assert!(session.is_guarded());
        assert!(!session.permitted());
        assert!(session.poll().is_none());
        assert!(!enqueue(&session, &writer, "denied"));
        drain(&writer, &[]);
    }
    state.send_replace((PrivacyState::On, 8));
    let session = guarded(&privacy);
    assert!(enqueue(&session, &writer, "provider closed before drain"));
    drop(state);
    assert!(!session.permitted());
    drain(&writer, &[]);
    assert_eq!(session.synced.load(Ordering::Acquire), 0);
}

#[test]
fn clipboard_protection_reauthorization_keeps_the_old_queue_entry_invalid() {
    let writer = ClipboardWriter::default();
    let (state, privacy) = watch::channel((PrivacyState::On, 0));
    let old = guarded(&privacy);
    assert!(enqueue(&old, &writer, "old ticket"));
    state.send_replace((PrivacyState::Off, 1));
    state.send_replace((PrivacyState::On, 2));
    let renewed = guarded(&privacy);
    assert!(!old.permitted());
    assert!(renewed.permitted());
    drain(&writer, &[]);
    assert_eq!(old.synced.load(Ordering::Acquire), 0);
    assert!(enqueue(&renewed, &writer, "new ticket"));
    drain(&writer, &["new ticket"]);
    assert_eq!(renewed.synced.load(Ordering::Acquire), hash("new ticket"));
}

#[test]
fn clipboard_protection_keeps_active_sessions_independent_and_latest_wins() {
    let writer = ClipboardWriter::default();
    let (state_a, privacy_a) = watch::channel((PrivacyState::On, 0));
    let (_state_b, privacy_b) = watch::channel((PrivacyState::On, 0));
    let a = guarded(&privacy_a);
    let b = guarded(&privacy_b);
    assert!(enqueue(&a, &writer, "superseded"));
    assert!(!enqueue(&b, &writer, "active B"));
    state_a.send_replace((PrivacyState::Off, 1));
    assert!(!enqueue(&a, &writer, "rejected A"));
    drain(&writer, &["active B"]);
    assert_eq!(a.synced.load(Ordering::Acquire), 0);
    assert_eq!(b.synced.load(Ordering::Acquire), hash("active B"));

    assert!(enqueue(&b, &writer, "dropped B"));
    drop(b);
    drain(&writer, &[]);
    let controller = ClipSync::from_guard(None, None);
    assert!(!controller.is_guarded());
    assert!(controller.permitted());
    assert!(enqueue(&controller, &writer, "controller"));
    drain(&writer, &["controller"]);
}

#[test]
fn clipboard_protection_stops_retries_after_ticket_loss() {
    let (state, privacy) = watch::channel((PrivacyState::On, 0));
    let session = guarded(&privacy);
    let mut attempts = 0;
    let written = protection::retry_write(
        || session.permitted(),
        || {
            attempts += 1;
            state.send_replace((PrivacyState::Off, 1));
            state.send_replace((PrivacyState::On, 2));
            false
        },
    );
    assert!(!written);
    assert_eq!(attempts, 1);
}

#[tokio::test]
async fn clipboard_protection_discards_image_read_completed_after_ticket_loss() {
    let (state, privacy) = watch::channel((PrivacyState::On, 0));
    let session = guarded(&privacy);
    let (_writer, mut changed) = watch::channel(());
    let read = async {
        state.send_replace((PrivacyState::Off, 1));
        state.send_replace((PrivacyState::On, 2));
        Some(vec![0_u8])
    };
    assert!(
        while_current(read, &mut changed, || session.permitted())
            .await
            .is_none()
    );
}

#[test]
fn guarded_read_checks_authority_before_call_and_handles_missing_tray() {
    let denied = protection::guarded_read(&|| false, || -> Option<u8> {
        panic!("denied read must not call the tray");
    });
    assert_eq!(denied, None);
    assert_eq!(protection::guarded_read(&|| true, || None::<u8>), None);
    assert_eq!(protection::guarded_read(&|| true, || Some(1)), Some(1));
}

#[test]
fn guarded_read_discards_reply_after_ticket_loss_and_reacquisition() {
    let (state, privacy) = watch::channel((PrivacyState::On, 0));
    let session = guarded(&privacy);
    let reply = protection::guarded_read(&|| session.permitted(), || {
        state.send_replace((PrivacyState::Off, 1));
        state.send_replace((PrivacyState::On, 2));
        Some(1)
    });
    assert_eq!(reply, None);
}

#[test]
fn unplaceable_offer_supersedes_only_its_sessions_pending_write() {
    let writer = ClipboardWriter::default();
    let a = ClipSync::guarded(Arc::new(|| true));
    let b = ClipSync::guarded(Arc::new(|| true));
    let denied: Guard = Some(Arc::new(|| false));
    assert!(enqueue(&a, &writer, "old"));
    assert!(!writer.prepare_offer(&a.synced, &a.guard, false));
    drain(&writer, &[]);

    assert!(enqueue(&b, &writer, "other"));
    assert!(!writer.prepare_offer(&a.synced, &a.guard, false));
    assert!(!writer.prepare_offer(&b.synced, &denied, false));
    assert!(!writer.prepare_offer(&b.synced, &denied, true));
    drain(&writer, &["other"]);

    assert!(enqueue(&b, &writer, "superseded globally"));
    assert!(writer.prepare_offer(&a.synced, &None, true));
    drain(&writer, &[]);
}

#[test]
fn unplaceable_offer_invalidates_retries_without_canceling_a_newer_writer() {
    let writer = ClipboardWriter::default();
    let a = ClipSync::guarded(Arc::new(|| true));
    let b = ClipSync::guarded(Arc::new(|| true));
    assert!(enqueue(&a, &writer, "retry"));
    let mut calls = 0;
    writer.drain(|update| {
        calls += 1;
        assert!(update.current());
        if calls == 1 {
            assert!(!writer.prepare_offer(&b.synced, &b.guard, false));
            assert!(update.current());
            assert!(!writer.prepare_offer(&a.synced, &a.guard, false));
            assert!(!update.current());
            assert!(!enqueue(&b, &writer, "newer"));
        } else {
            assert!(!writer.prepare_offer(&a.synced, &a.guard, false));
            assert!(update.current());
        }
        None
    });
    assert_eq!(calls, 2);
}
