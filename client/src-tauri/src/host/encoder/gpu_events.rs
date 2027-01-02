//! Test-only #179 GPU readback fixture. Records traffic only inside `capture`; no OS or device access.

use std::cell::RefCell;
use std::panic::{AssertUnwindSafe, catch_unwind};

use super::gpu_probe::{Format, Traffic};

#[derive(Default)]
struct Scope {
    active: bool,
    poisoned: bool,
    invalid: bool,
    resized: bool,
    gpu_conversions: u64,
    cpu_conversions: u64,
    traffic: Traffic,
}

thread_local! {
    static SCOPE: RefCell<Scope> = RefCell::new(Scope::default());
}

fn clear(scope: &mut Scope) { *scope = Scope::default(); }

struct Guard { armed: bool }

impl Guard {
    fn new() -> Self { Self { armed: true } }

    fn finish<T>(mut self, value: T) -> Option<(T, Traffic, bool)> {
        let recorded = SCOPE.with(|cell| {
            let mut scope = cell.borrow_mut();
            let single_path = scope.gpu_conversions == 0 || scope.cpu_conversions == 0;
            let valid = scope.active && !scope.invalid && !scope.poisoned && single_path;
            let out = valid.then_some((scope.traffic, scope.resized));
            clear(&mut scope);
            out
        });
        self.armed = false;
        recorded.map(|(traffic, resized)| (value, traffic, resized))
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        if !self.armed { return; }
        let panicking = std::thread::panicking();
        SCOPE.with(|cell| {
            let mut scope = cell.borrow_mut();
            clear(&mut scope);
            scope.poisoned = panicking;
        });
    }
}

fn begin() -> bool {
    SCOPE.with(|cell| {
        let mut scope = cell.borrow_mut();
        if scope.active { return false; }
        if scope.poisoned { clear(&mut scope); return false; }
        clear(&mut scope);
        scope.active = true;
        true
    })
}

pub(crate) fn capture<T>(f: impl FnOnce() -> T) -> Option<(T, Traffic, bool)> {
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        if !begin() { return None; }
        let guard = Guard::new();
        let value = f();
        guard.finish(value)
    }));
    match outcome {
        Ok(result) => result,
        Err(_) => {
            SCOPE.with(|cell| {
                let mut scope = cell.borrow_mut();
                clear(&mut scope);
            });
            None
        }
    }
}

fn apply(update: impl FnOnce(&mut Traffic) -> Option<()>) {
    SCOPE.with(|cell| {
        let mut scope = cell.borrow_mut();
        if !scope.active || scope.poisoned || scope.invalid { return; }
        let mut next = scope.traffic;
        if update(&mut next).is_some() {
            scope.traffic = next;
        } else {
            scope.invalid = true;
        }
    });
}

fn convert(gpu: bool, width: u32, height: u32) {
    SCOPE.with(|cell| {
        let mut scope = cell.borrow_mut();
        if !scope.active || scope.poisoned || scope.invalid { return; }
        let mut next = scope.traffic;
        let converted = if gpu {
            next.convert_gpu(Format::Nv12, width, height)
        } else {
            next.convert_cpu(Format::Nv12, width, height)
        };
        if converted.is_none() {
            scope.invalid = true;
            return;
        }
        let counter = if gpu { scope.gpu_conversions } else { scope.cpu_conversions };
        match counter.checked_add(1) {
            Some(count) => {
                if gpu { scope.gpu_conversions = count; } else { scope.cpu_conversions = count; }
                scope.traffic = next;
            }
            None => scope.invalid = true,
        }
    });
}

pub(crate) fn raw_readback(width: u32, height: u32, pitch: u32) {
    apply(|traffic| traffic.readback(Format::Bgra, width, height, pitch));
}

pub(crate) fn gpu_copy(width: u32, height: u32) {
    apply(|traffic| traffic.copy_gpu(Format::Bgra, width, height));
}

pub(crate) fn gpu_nv12(width: u32, height: u32) {
    convert(true, width, height);
}

pub(crate) fn cpu_nv12(width: u32, height: u32) {
    convert(false, width, height);
}

pub(crate) fn cpu_resize() {
    SCOPE.with(|cell| {
        let mut scope = cell.borrow_mut();
        if scope.active && !scope.poisoned && !scope.invalid { scope.resized = true; }
    });
}

pub(crate) fn upload(width: u32, height: u32) {
    apply(|traffic| traffic.upload(Format::Bgra, width, height));
}

#[cfg(test)]
mod tests {
    use super::super::gpu_probe::{Sample, Trial, pair_matches};
    use super::*;

    const TRAFFIC_ZERO: Traffic = Traffic {
        gpu_copies: 0, gpu_bytes: 0, readbacks: 0, readback_bytes: 0, padded_bytes: 0,
        uploads: 0, upload_bytes: 0, conversions: 0, converted_bytes: 0,
        gpu_conversions: 0, cpu_conversions: 0, readback_size: None, conversion_size: None,
    };

    #[test]
    fn calls_outside_scope_are_uncounted_and_leave_no_state() {
        raw_readback(64, 64, 256);
        gpu_copy(64, 64);
        gpu_nv12(64, 64);
        cpu_nv12(64, 64);
        cpu_resize();
        upload(64, 64);
        raw_readback(0, 0, 0);
        raw_readback(64, 64, 8);
        let (value, traffic, resized) = capture(|| { gpu_copy(8, 8); 42u32 }).unwrap();
        assert_eq!((value, resized), (42, false));
        assert_eq!(traffic, Traffic { gpu_copies: 1, gpu_bytes: 256, ..TRAFFIC_ZERO });
        cpu_resize();
        upload(8, 8);
        let (_, traffic, resized) = capture(|| ()).unwrap();
        assert_eq!((traffic, resized), (TRAFFIC_ZERO, false));
    }

    #[test]
    fn captures_do_not_leak_or_accumulate_across_runs() {
        let (_, first, resized) = capture(|| {
            raw_readback(64, 48, 320);
            cpu_nv12(32, 32);
            cpu_resize();
            upload(32, 32);
        }).unwrap();
        assert!(resized);
        assert_eq!(first, Traffic {
            readbacks: 1, readback_bytes: 12_288, padded_bytes: 15_360, uploads: 1,
            upload_bytes: 4_096, conversions: 1, converted_bytes: 1_536,
            cpu_conversions: 1, readback_size: Some((64, 48)),
            conversion_size: Some((32, 32)), ..TRAFFIC_ZERO
        });
        let (_, second, resized) = capture(|| gpu_nv12(16, 16)).unwrap();
        assert!(!resized);
        assert_eq!(second, Traffic {
            conversions: 1, converted_bytes: 384, gpu_conversions: 1,
            conversion_size: Some((16, 16)), ..TRAFFIC_ZERO
        });
        let (_, third, resized) = capture(|| gpu_nv12(16, 16)).unwrap();
        assert_eq!((third, resized), (second, false));
        let (_, fourth, resized) = capture(|| raw_readback(64, 48, 256)).unwrap();
        assert_eq!((fourth, resized), (Traffic {
            readbacks: 1, readback_bytes: 12_288, padded_bytes: 12_288,
            readback_size: Some((64, 48)), ..TRAFFIC_ZERO
        }, false));
        let (_, fifth, resized) = capture(|| cpu_resize()).unwrap();
        assert_eq!((fifth, resized), (TRAFFIC_ZERO, true));
    }

    #[test]
    fn invalid_dimensions_and_overflow_fail_closed_without_stale_counts() {
        assert!(capture(|| raw_readback(0, 4, 16)).is_none());
        assert!(capture(|| raw_readback(4, 0, 16)).is_none());
        assert!(capture(|| raw_readback(4, 4, 0)).is_none());
        assert!(capture(|| raw_readback(4, 4, 15)).is_none());
        assert!(capture(|| raw_readback(u32::MAX, u32::MAX, u32::MAX)).is_none());
        assert!(capture(|| gpu_copy(0, 4)).is_none());
        assert!(capture(|| gpu_copy(4, 0)).is_none());
        assert!(capture(|| gpu_copy(u32::MAX, u32::MAX)).is_none());
        assert!(capture(|| gpu_nv12(3, 4)).is_none());
        assert!(capture(|| gpu_nv12(4, 3)).is_none());
        assert!(capture(|| gpu_nv12(0, 0)).is_none());
        assert!(capture(|| gpu_nv12(u32::MAX - 1, u32::MAX - 1)).is_none());
        assert!(capture(|| cpu_nv12(3, 4)).is_none());
        assert!(capture(|| cpu_nv12(4, 3)).is_none());
        assert!(capture(|| cpu_nv12(u32::MAX - 1, u32::MAX - 1)).is_none());
        assert!(capture(|| upload(0, 4)).is_none());
        assert!(capture(|| upload(4, 0)).is_none());
        assert!(capture(|| upload(u32::MAX, u32::MAX)).is_none());
        assert!(capture(|| { gpu_copy(64, 64); raw_readback(64, 64, 100); }).is_none());
        assert!(capture(|| { raw_readback(64, 64, 100); gpu_copy(64, 64); }).is_none());
        assert!(capture(|| { cpu_nv12(16, 16); cpu_nv12(3, 4); cpu_resize(); }).is_none());
        let (_, traffic, resized) = capture(|| { cpu_nv12(8, 8); cpu_resize(); }).unwrap();
        assert_eq!((traffic, resized), (Traffic {
            conversions: 1, converted_bytes: 96, cpu_conversions: 1,
            conversion_size: Some((8, 8)), ..TRAFFIC_ZERO
        }, true));
        let (_, traffic, _) = capture(|| gpu_copy(8, 8)).unwrap();
        assert_eq!(traffic, Traffic { gpu_copies: 1, gpu_bytes: 256, ..TRAFFIC_ZERO });
    }

    #[test]
    fn gpu_and_cpu_conversion_paths_are_tagged_independently_and_mixing_fails_closed() {
        let (_, gpu, resized) = capture(|| gpu_nv12(16, 16)).unwrap();
        assert!(!resized);
        assert_eq!(gpu, Traffic { conversions: 1, converted_bytes: 384, gpu_conversions: 1, conversion_size: Some((16, 16)), ..TRAFFIC_ZERO });
        let (_, cpu, _) = capture(|| cpu_nv12(16, 16)).unwrap();
        assert_eq!(cpu, Traffic { conversions: 1, converted_bytes: 384, cpu_conversions: 1, conversion_size: Some((16, 16)), ..TRAFFIC_ZERO });
        assert!(capture(|| { gpu_nv12(16, 16); cpu_nv12(16, 16); }).is_none());
        assert!(capture(|| { cpu_nv12(16, 16); gpu_nv12(16, 16); }).is_none());
        let (_, gpu_path, resized) = capture(|| { gpu_copy(64, 64); gpu_nv12(64, 64); }).unwrap();
        assert!(!resized);
        assert_eq!(gpu_path, Traffic {
            gpu_copies: 1, gpu_bytes: 16_384, conversions: 1, converted_bytes: 6_144,
            gpu_conversions: 1, conversion_size: Some((64, 64)), ..TRAFFIC_ZERO
        });
        let (_, memory_path, resized) = capture(|| {
            raw_readback(64, 64, 320);
            cpu_resize();
            cpu_nv12(32, 32);
            upload(32, 32);
        }).unwrap();
        assert!(resized);
        assert_eq!(memory_path, Traffic {
            readbacks: 1, readback_bytes: 16_384, padded_bytes: 20_480, uploads: 1,
            upload_bytes: 4_096, conversions: 1, converted_bytes: 1_536,
            cpu_conversions: 1, readback_size: Some((64, 64)),
            conversion_size: Some((32, 32)), ..TRAFFIC_ZERO
        });
        let (_, clean, resized) = capture(|| cpu_nv12(8, 8)).unwrap();
        assert_eq!((clean, resized), (Traffic {
            conversions: 1, converted_bytes: 96, cpu_conversions: 1,
            conversion_size: Some((8, 8)), ..TRAFFIC_ZERO
        }, false));
    }

    #[test]
    fn unwind_does_not_leak_stale_counts_or_resize_flag() {
        let unwound = capture::<()>(|| {
            gpu_copy(64, 64);
            raw_readback(64, 64, 320);
            cpu_nv12(16, 16);
            cpu_resize();
            panic!("fixture unwind");
        });
        assert!(unwound.is_none());
        let (value, traffic, resized) = capture(|| { gpu_nv12(16, 16); 3u32 }).unwrap();
        assert_eq!((value, resized), (3, false));
        assert_eq!(traffic, Traffic {
            conversions: 1, converted_bytes: 384, gpu_conversions: 1,
            conversion_size: Some((16, 16)), ..TRAFFIC_ZERO
        });
        let (_, traffic, resized) = capture(|| ()).unwrap();
        assert_eq!((traffic, resized), (TRAFFIC_ZERO, false));
    }

    #[test]
    fn poisoned_scope_fails_closed_once_then_heals() {
        SCOPE.with(|cell| cell.borrow_mut().poisoned = true);
        assert!(capture(|| gpu_copy(8, 8)).is_none());
        assert!(!SCOPE.with(|cell| cell.borrow().poisoned));
        let (value, traffic, resized) = capture(|| { cpu_resize(); 5u8 }).unwrap();
        assert_eq!((value, traffic, resized), (5, TRAFFIC_ZERO, true));
    }

    #[test]
    fn scopes_and_poison_are_thread_local() {
        use std::sync::{Arc, Barrier};
        let barrier = Arc::new(Barrier::new(2));
        let worker_barrier = Arc::clone(&barrier);
        let worker = std::thread::spawn(move || {
            let (_, traffic, resized) = capture(|| {
                raw_readback(64, 48, 320);
                worker_barrier.wait();
                cpu_nv12(32, 32);
                cpu_resize();
                upload(32, 32);
            }).unwrap();
            (traffic, resized)
        });
        let (_, traffic, resized) = capture(|| {
            gpu_copy(16, 16);
            barrier.wait();
            gpu_nv12(16, 16);
        }).unwrap();
        let (worker_traffic, worker_resized) = worker.join().unwrap();
        assert!(!resized);
        assert_eq!(traffic, Traffic {
            gpu_copies: 1, gpu_bytes: 1_024, conversions: 1, converted_bytes: 384,
            gpu_conversions: 1, conversion_size: Some((16, 16)), ..TRAFFIC_ZERO
        });
        assert!(worker_resized);
        assert_eq!(worker_traffic, Traffic {
            readbacks: 1, readback_bytes: 12_288, padded_bytes: 15_360, uploads: 1,
            upload_bytes: 4_096, conversions: 1, converted_bytes: 1_536,
            cpu_conversions: 1, readback_size: Some((64, 48)),
            conversion_size: Some((32, 32)), ..TRAFFIC_ZERO
        });

        let barrier = Arc::new(Barrier::new(2));
        let child_barrier = Arc::clone(&barrier);
        let side = std::thread::spawn(move || {
            raw_readback(64, 64, 256);
            child_barrier.wait();
            gpu_copy(64, 64);
            gpu_nv12(64, 64);
            cpu_resize();
        });
        let (_, traffic, resized) = capture(|| {
            barrier.wait();
            gpu_nv12(8, 8);
        }).unwrap();
        side.join().unwrap();
        assert!(!resized);
        assert_eq!(traffic, Traffic {
            conversions: 1, converted_bytes: 96, gpu_conversions: 1,
            conversion_size: Some((8, 8)), ..TRAFFIC_ZERO
        });

        let panicking = std::thread::spawn(|| {
            let failed = capture::<()>(|| { gpu_copy(8, 8); panic!("worker unwind"); });
            assert!(failed.is_none());
            capture(|| gpu_nv12(8, 8)).unwrap().1
        });
        let other = std::thread::spawn(|| capture(|| cpu_nv12(8, 8)).unwrap().1);
        let worker_traffic = panicking.join().unwrap();
        let other_traffic = other.join().unwrap();
        assert_eq!(worker_traffic, Traffic {
            conversions: 1, converted_bytes: 96, gpu_conversions: 1,
            conversion_size: Some((8, 8)), ..TRAFFIC_ZERO
        });
        assert_eq!(other_traffic, Traffic {
            conversions: 1, converted_bytes: 96, cpu_conversions: 1,
            conversion_size: Some((8, 8)), ..TRAFFIC_ZERO
        });
    }

    fn sample(traffic: Traffic, resized: bool) -> Sample {
        Sample { latency_us: 10, cpu_100ns: 0, bytes: 1_000, traffic, resized }
    }

    fn trial(source: (u32, u32), output: (u32, u32)) -> Trial {
        Trial { source, output, adapter: Some(7), mft: Some(11) }
    }

    #[test]
    fn captures_satisfy_pair_validation_and_preserve_path_markers() {
        let source = (64u32, 64u32);
        let output = (32u32, 32u32);
        let scaled = trial(source, output);
        let gpu: Vec<Sample> = (0..3).map(|_| {
            let (_, traffic, resized) = capture(|| {
                gpu_copy(source.0, source.1);
                gpu_nv12(output.0, output.1);
            }).unwrap();
            sample(traffic, resized)
        }).collect();
        let memory: Vec<Sample> = (0..3).map(|_| {
            let (_, traffic, resized) = capture(|| {
                raw_readback(source.0, source.1, 320);
                cpu_resize();
                cpu_nv12(output.0, output.1);
                upload(output.0, output.1);
            }).unwrap();
            sample(traffic, resized)
        }).collect();
        assert!(pair_matches(&gpu, &memory, 3, scaled, scaled));

        let same = trial(source, source);
        let gpu_same: Vec<Sample> = (0..3).map(|_| {
            let (_, traffic, resized) = capture(|| gpu_nv12(source.0, source.1)).unwrap();
            sample(traffic, resized)
        }).collect();
        let memory_same: Vec<Sample> = (0..3).map(|_| {
            let (_, traffic, resized) = capture(|| {
                raw_readback(source.0, source.1, 256);
                cpu_nv12(source.0, source.1);
            }).unwrap();
            sample(traffic, resized)
        }).collect();
        assert!(pair_matches(&gpu_same, &memory_same, 3, same, same));

        let gpu_readback: Vec<Sample> = (0..3).map(|_| {
            let (_, traffic, resized) = capture(|| {
                raw_readback(source.0, source.1, 256);
                gpu_nv12(output.0, output.1);
            }).unwrap();
            sample(traffic, resized)
        }).collect();
        assert!(!pair_matches(&gpu_readback, &memory, 3, scaled, scaled));
        let cpu_without_readback: Vec<Sample> = (0..3).map(|_| {
            let (_, traffic, resized) = capture(|| {
                cpu_resize();
                cpu_nv12(output.0, output.1);
            }).unwrap();
            sample(traffic, resized)
        }).collect();
        assert!(!pair_matches(&gpu, &cpu_without_readback, 3, scaled, scaled));
        assert!(!pair_matches(&gpu, &memory, 2, scaled, scaled));
    }

    #[test]
    fn nested_capture_returns_none_without_running_or_disturbing_outer() {
        let inner_ran = std::cell::Cell::new(false);
        let (value, traffic, resized) = capture(|| {
            gpu_copy(16, 16);
            let inner = capture(|| { inner_ran.set(true); cpu_nv12(16, 16); cpu_resize(); 7u8 });
            assert!(inner.is_none());
            gpu_nv12(16, 16);
            9u32
        }).unwrap();
        assert!(!inner_ran.get());
        assert_eq!((value, resized), (9, false));
        assert_eq!(traffic, Traffic {
            gpu_copies: 1, gpu_bytes: 1_024, conversions: 1, converted_bytes: 384,
            gpu_conversions: 1, conversion_size: Some((16, 16)), ..TRAFFIC_ZERO
        });
        let (_, next, resized) = capture(|| { cpu_nv12(8, 8); cpu_resize(); }).unwrap();
        assert_eq!((next, resized), (Traffic {
            conversions: 1, converted_bytes: 96, cpu_conversions: 1,
            conversion_size: Some((8, 8)), ..TRAFFIC_ZERO
        }, true));
    }

    #[test]
    fn exact_bytes_are_independent_per_operation_and_pitch() {
        let (_, traffic, resized) = capture(|| raw_readback(64, 48, 320)).unwrap();
        assert!(!resized);
        assert_eq!(traffic, Traffic {
            readbacks: 1, readback_bytes: 12_288, padded_bytes: 15_360,
            readback_size: Some((64, 48)), ..TRAFFIC_ZERO
        });
        let (_, traffic, _) = capture(|| raw_readback(64, 48, 256)).unwrap();
        assert_eq!(traffic, Traffic {
            readbacks: 1, readback_bytes: 12_288, padded_bytes: 12_288,
            readback_size: Some((64, 48)), ..TRAFFIC_ZERO
        });
        let (_, traffic, _) = capture(|| raw_readback(1920, 1080, 8000)).unwrap();
        assert_eq!(traffic, Traffic {
            readbacks: 1, readback_bytes: 8_294_400, padded_bytes: 8_640_000,
            readback_size: Some((1920, 1080)), ..TRAFFIC_ZERO
        });
        let (_, traffic, _) = capture(|| raw_readback(3, 5, 16)).unwrap();
        assert_eq!(traffic, Traffic {
            readbacks: 1, readback_bytes: 60, padded_bytes: 80,
            readback_size: Some((3, 5)), ..TRAFFIC_ZERO
        });
        let (_, traffic, _) = capture(|| gpu_copy(64, 48)).unwrap();
        assert_eq!(traffic, Traffic { gpu_copies: 1, gpu_bytes: 12_288, ..TRAFFIC_ZERO });
        let (_, traffic, _) = capture(|| gpu_copy(3, 5)).unwrap();
        assert_eq!(traffic, Traffic { gpu_copies: 1, gpu_bytes: 60, ..TRAFFIC_ZERO });
        let (_, traffic, _) = capture(|| upload(64, 48)).unwrap();
        assert_eq!(traffic, Traffic { uploads: 1, upload_bytes: 12_288, ..TRAFFIC_ZERO });
        let (_, traffic, _) = capture(|| upload(3, 5)).unwrap();
        assert_eq!(traffic, Traffic { uploads: 1, upload_bytes: 60, ..TRAFFIC_ZERO });
        let (_, traffic, _) = capture(|| gpu_nv12(1920, 1080)).unwrap();
        assert_eq!(traffic, Traffic {
            conversions: 1, converted_bytes: 3_110_400, gpu_conversions: 1,
            conversion_size: Some((1920, 1080)), ..TRAFFIC_ZERO
        });
        let (_, traffic, _) = capture(|| cpu_nv12(32, 32)).unwrap();
        assert_eq!(traffic, Traffic {
            conversions: 1, converted_bytes: 1_536, cpu_conversions: 1,
            conversion_size: Some((32, 32)), ..TRAFFIC_ZERO
        });
        let (_, traffic, _) = capture(|| gpu_nv12(64, 48)).unwrap();
        assert_eq!(traffic, Traffic {
            conversions: 1, converted_bytes: 4_608, gpu_conversions: 1,
            conversion_size: Some((64, 48)), ..TRAFFIC_ZERO
        });
        let (_, traffic, resized) = capture(|| cpu_resize()).unwrap();
        assert_eq!((traffic, resized), (TRAFFIC_ZERO, true));
    }
}
