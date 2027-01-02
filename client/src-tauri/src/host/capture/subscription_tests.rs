//! Software-only test: synthetic subscription refcounts, frame slot and HUB cleanup.
use super::*;
use std::collections::hash_map::Entry;

const KEY: Key = (u8::MAX - 1, u16::MAX, true, u64::MAX);
const PIXELS: usize = 2 * 2 * 4;

// Removes only our own synthetic registration if a panic unwinds before retirement.
struct Registration(std::sync::Weak<CaptureShared>);

impl Drop for Registration {
    fn drop(&mut self) {
        let mut hub = HUB.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let ours = match hub.get(&KEY) {
            Some(current) => std::sync::Weak::ptr_eq(current, &self.0),
            None => false,
        };
        if ours {
            hub.remove(&KEY);
        }
    }
}

// Vacant check first: never replace another test's or a real display's key.
fn register(shared: &Arc<CaptureShared>) -> Registration {
    let weak = Arc::downgrade(shared);
    let inserted = {
        let mut hub = HUB.lock().unwrap();
        match hub.entry(KEY) {
            Entry::Vacant(slot) => {
                slot.insert(weak.clone());
                true
            }
            Entry::Occupied(_) => false,
        }
    };
    assert!(inserted, "synthetic key is already registered");
    Registration(weak)
}

fn join(shared: &Arc<CaptureShared>, fps: u8, draw: bool) -> Subscription {
    let id = NEXT_SUB.fetch_add(1, Ordering::Relaxed);
    let old = shared.subs.lock().unwrap().insert(id, Want { fps, draw });
    assert!(old.is_none(), "subscription id was reused");
    Subscription { shared: Arc::clone(shared), id }
}

fn synthetic() -> Arc<CaptureShared> {
    Arc::new(CaptureShared {
        key: KEY,
        slot: FrameSlot::new(),
        stop: AtomicBool::new(false),
        subs: Mutex::default(),
    })
}

#[test]
fn subscription_lifecycle_and_frame_slot_are_isolated() {
    for cycle in 0u32..100 {
        let shared = synthetic();
        let _registration = register(&shared);
        let shared_weak = Arc::downgrade(&shared);

        let auxiliary = join(&shared, 144, true);
        let auxiliary_id = auxiliary.id;
        let video = join(&shared, 60, false);
        assert_eq!(shared.max_fps(), 144);
        assert!(shared.wants_drawn());

        // Use the retained video subscription's slot for both frames.
        let slot = video.slot();
        let tag_a = (cycle as u8).wrapping_mul(2);
        let tag_b = tag_a.wrapping_add(1);
        assert_ne!(tag_a, tag_b);
        let a = Arc::new(Frame::from_pixels(2, 2, vec![tag_a; PIXELS], Instant::now()));
        slot.publish(CaptureUpdate { frame: Some(a.clone()), ..Default::default() });
        drop(a);
        let (seq_a, got_a) = slot.try_newer(0, false).expect("first synthetic frame");
        assert!(seq_a > 0);
        let pixels_a = got_a.pixels().expect("first frame pixels").to_vec();
        assert!(pixels_a.iter().all(|&p| p == tag_a));
        assert!(slot.try_newer(seq_a, false).is_none());
        drop(got_a);

        // Dropping the auxiliary subscriber after the first frame leaves video alive.
        drop(auxiliary);
        let (remaining_count, auxiliary_present, video_want) = {
            let subs = shared.subs.lock().unwrap();
            (
                subs.len(),
                subs.contains_key(&auxiliary_id),
                subs.get(&video.id).map(|want| (want.fps, want.draw)),
            )
        };
        assert_eq!(remaining_count, 1);
        assert!(!auxiliary_present);
        let (video_fps, video_draw) = video_want.expect("video subscriber remains");
        assert_eq!(video_fps, 60);
        assert!(!video_draw);
        assert!(!shared.stop.load(Ordering::Acquire));
        assert_eq!(shared.max_fps(), 60);
        assert!(!shared.wants_drawn());
        {
            let registered = {
                let hub = HUB.lock().unwrap();
                hub.get(&KEY).and_then(|weak| weak.upgrade())
            };
            let registered = registered.expect("registered");
            assert!(Arc::ptr_eq(&registered, &shared));
        }

        let b = Arc::new(Frame::from_pixels(2, 2, vec![tag_b; PIXELS], Instant::now()));
        slot.publish(CaptureUpdate { frame: Some(b.clone()), ..Default::default() });
        drop(b);
        let (seq_b, got_b) = slot.try_newer(seq_a, false).expect("changed synthetic frame");
        assert_ne!(seq_b, seq_a);
        assert_eq!(seq_b, seq_a + 1);
        let pixels_b = got_b.pixels().expect("changed frame pixels").to_vec();
        assert!(pixels_b.iter().all(|&p| p == tag_b));
        assert_ne!(pixels_b, pixels_a);
        assert!(slot.try_newer(seq_b, false).is_none());
        let frame_weak = Arc::downgrade(&got_b);

        drop(video);
        assert!(shared.stop.load(Ordering::Acquire));
        let subs_empty = shared.subs.lock().unwrap().is_empty();
        assert!(subs_empty);
        let retired = {
            let hub = HUB.lock().unwrap();
            !hub.contains_key(&KEY)
        };
        assert!(retired, "retired key must be removed");
        drop(got_b);
        drop(shared);
        assert!(shared_weak.upgrade().is_none(), "shared allocation released");
        assert!(frame_weak.upgrade().is_none(), "owned frame released");
    }
}
