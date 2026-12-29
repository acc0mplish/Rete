use std::ffi::c_void;
use std::ptr::NonNull;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

// A late reply can read this clock even after its worker has released the ticket.
static ORIGIN: OnceLock<Instant> = OnceLock::new();

extern "C" fn reply_tick() -> u64 {
    let now = Instant::now();
    ORIGIN
        .get()
        .and_then(|origin| now.checked_duration_since(*origin))
        .and_then(|elapsed| u64::try_from(elapsed.as_nanos()).ok())
        .and_then(|nanos| nanos.checked_add(1))
        .unwrap_or(0)
}

fn reply_time(tick: u64) -> Option<Instant> {
    ORIGIN
        .get()?
        .checked_add(Duration::from_nanos(tick.checked_sub(1)?))
}

unsafe extern "C" {
    fn rete_owner_prepare() -> *mut c_void;
    fn rete_owner_start(ticket: *mut c_void, clock: extern "C" fn() -> u64);
    fn rete_owner_wait(ticket: *mut c_void) -> u64;
    fn rete_owner_release(ticket: *mut c_void);
}

// Created, started, waited on and dropped on one blocking worker.
struct Ticket(NonNull<c_void>);

impl Drop for Ticket {
    fn drop(&mut self) {
        // Balance the retained reference even when cancelled before start.
        unsafe { rete_owner_release(self.0.as_ptr()) }
    }
}

impl Ticket {
    fn wait(self) -> Option<Instant> {
        reply_time(unsafe { rete_owner_wait(self.0.as_ptr()) })
    }
}

type Wait = Box<dyn FnOnce() -> Option<Instant>>;

pub(super) fn prepare() -> Option<impl FnOnce() -> Wait> {
    let ticket = Ticket(NonNull::new(unsafe { rete_owner_prepare() })?);
    Some(move || -> Wait {
        ORIGIN.get_or_init(Instant::now);
        unsafe { rete_owner_start(ticket.0.as_ptr(), reply_tick) };
        Box::new(move || ticket.wait())
    })
}
