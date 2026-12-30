use super::*;

fn guarded_queue() -> (PacketQueue, Arc<AtomicBool>) {
    let valid = Arc::new(AtomicBool::new(true));
    let ticket = valid.clone();
    let queue = PacketQueue::with_guard(QUEUE, Some(Arc::new(move || {
        ticket.load(Ordering::Acquire)
    })));
    (queue, valid)
}

#[test]
fn guarded_admission_and_dequeue_permanently_discard_packets() {
    for revoke_at in [0, 1, 2] {
        let (queue, valid) = guarded_queue();
        queue.push(vec![1]);
        assert_eq!(queue.queued(), 1);
        valid.store(false, Ordering::Release);
        match revoke_at {
            0 => queue.push(vec![2]),
            1 => assert_eq!(queue.try_recv(), None),
            _ => assert_eq!(queue.recv_timeout(Duration::ZERO), None),
        }
        valid.store(true, Ordering::Release);
        queue.push(vec![3]);
        assert!(queue.is_closed());
        assert_eq!(queue.queued(), 0);
        assert_eq!(queue.try_recv(), None);
        let (fresh, _) = guarded_queue();
        fresh.push(vec![4]);
        assert_eq!(fresh.try_recv(), Some(vec![4]));
    }
}

#[test]
fn invalid_ticket_never_calls_backend_open() {
    let (queue, valid) = guarded_queue();
    valid.store(false, Ordering::Release);
    let (status, _) = watch::channel((MicState::Preparing, None));
    render(&queue, &AtomicBool::new(false), &status, || {
        panic!("revoked ticket reached backend open")
    });
    assert!(queue.is_closed());
}

struct FakeOutput {
    valid: Arc<AtomicBool>,
    revoke_during_write: bool,
    writes: Vec<Vec<u8>>,
}

impl Output for FakeOutput {
    fn format(&self) -> Format {
        Format {
            sample: Sample::I16,
            channels: 1,
            rate: AUDIO_SAMPLE_RATE,
            block_align: 2,
        }
    }

    fn buffered(&mut self) -> Result<(usize, usize)> {
        if !self.revoke_during_write {
            self.valid.store(false, Ordering::Release);
        }
        Ok((0, 8))
    }

    fn write(&mut self, frames: usize, fill: &mut dyn FnMut(&mut [u8])) -> Result<()> {
        self.valid.store(false, Ordering::Release);
        let mut buf = vec![0xff; frames * 2];
        fill(&mut buf);
        self.writes.push(buf);
        Ok(())
    }
}

#[test]
fn revocation_blocks_decoded_backlog_before_write_and_during_fill() {
    for revoke_during_write in [false, true] {
        let (queue, valid) = guarded_queue();
        let mut out = FakeOutput {
            valid: valid.clone(),
            revoke_during_write,
            writes: Vec::new(),
        };
        let mut playout = Playout::new().unwrap();
        playout.queue.resize(TARGET, 0.5);
        let mut resampler = Resampler::new(AUDIO_SAMPLE_RATE);
        feed(&queue, &mut out, &mut resampler, &mut playout).unwrap();
        assert!(queue.is_closed());
        assert_eq!(playout.queued(), TARGET);
        if revoke_during_write {
            assert_eq!(out.writes, [vec![0; 16]]);
        } else {
            assert!(out.writes.is_empty());
        }

        valid.store(true, Ordering::Release);
        feed(&queue, &mut out, &mut resampler, &mut playout).unwrap();
        assert_eq!(out.writes.len(), revoke_during_write as usize);
        assert_eq!(playout.queued(), TARGET);
    }
}
