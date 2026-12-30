use super::sequence_guard::Sample;
use super::*;

fn session() -> ClipSync {
    ClipSync::guarded(Arc::new(|| true))
}

#[test]
fn first_poll_baselines_even_when_watch_already_saw_copies() {
    let mut sample = Sample::INITIAL;
    sample.restored();
    sample.changed();
    let mut sync = session();
    assert_eq!(sync.read_sequence(sample), None);
    assert_eq!(sync.read_sequence(sample), None);
    sample.changed();
    assert_eq!(sync.read_sequence(sample), Some(sample.seq));
    sync.last_seq = Some(sample);
    assert_eq!(sync.read_sequence(sample), None);
}

#[test]
fn reconnect_bump_only_triggers_ordinary_sync_even_when_errors_are_skipped() {
    for poll_offline in [true, false] {
        let mut sample = Sample::INITIAL;
        let mut sync = session();
        let mut normal = ClipSync::from_guard(None, Some(sample.seq));
        assert_eq!(sync.read_sequence(sample), None);
        sample.restored();
        assert_eq!(sync.read_sequence(sample), None);
        sample.lost();
        if poll_offline {
            assert_eq!(sync.read_sequence(sample), None);
        }
        sample.lost();
        sample.restored();
        assert_eq!(sample.seq, 3);
        assert_eq!(normal.read_sequence(Sample::ordinary(sample.seq)), Some(3));
        assert_eq!(sync.read_sequence(sample), None);
        assert_eq!(sync.read_sequence(sample), None);
        sample.changed();
        assert_eq!(sync.read_sequence(sample), Some(4));
    }
}

#[test]
fn reconnect_discards_stale_reads_and_preserves_first_new_change() {
    for skip_restore in [true, false] {
        let mut sample = Sample::INITIAL;
        sample.restored();
        let mut sync = session();
        assert_eq!(sync.read_sequence(sample), None);
        sample.changed();
        let started = sample;
        assert_eq!(sync.read_sequence(sample), Some(sample.seq));
        let (tx, rx) = tokio::sync::oneshot::channel();
        {
            let mut reads = sync.protected_reader.as_ref().unwrap().0.lock().unwrap();
            reads.latest = Some((sample.seq, Some(Arc::new(Clip::Text("old".into())))));
            reads.pending = Some(Pending {
                seq: sample.seq,
                started: Instant::now(),
                rx,
                slow: false,
            });
        }
        sample.lost();
        sample.restored();
        assert_ne!(started, sample);
        if !skip_restore {
            assert_eq!(sync.read_sequence(sample), None);
        }
        sample.changed();
        assert_eq!(sync.read_sequence(sample), Some(sample.seq));
        let late = Arc::new(Clip::Text("late".into()));
        assert!(tx.send(Ok(Some(late))).is_err());
        {
            let mut reads = sync.protected_reader.as_ref().unwrap().0.lock().unwrap();
            assert!(reads.pending.is_none() && reads.latest.is_none());
            reads.latest = Some((sample.seq, None));
        }
        assert_eq!(sync.read_sequence(sample), Some(sample.seq));
        let reads = sync.protected_reader.as_ref().unwrap().0.lock().unwrap();
        assert!(reads.latest.is_some());
    }
}
