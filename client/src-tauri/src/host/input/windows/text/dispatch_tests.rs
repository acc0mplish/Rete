use std::cell::Cell;

use super::{dispatch_if, scan_codes, send_keys, unicode};

#[test]
fn unicode_dispatch_checks_permission_after_preparation() {
    let allowed = Cell::new(true);
    let batch = unicode("A🌱");
    allowed.set(false);
    dispatch_if(&batch, || allowed.get(), |_| panic!("unexpected dispatch"));
}

#[test]
fn scan_dispatch_checks_permission_after_conversion() {
    let allowed = Cell::new(true);
    let batch = scan_codes("A", |_| {
        allowed.set(false);
        Some((0x1e, true))
    })
    .unwrap();
    dispatch_if(&batch, || allowed.get(), |_| panic!("unexpected dispatch"));
}

#[test]
fn scan_dispatch_releases_pressed_keys_after_permission_changes() {
    let allowed = Cell::new(true);
    let calls = Cell::new(0);
    let batch = scan_codes("A", |_| Some((0x1e, true))).unwrap();
    dispatch_if(
        &batch,
        || allowed.get(),
        |keys| {
            send_keys(keys, |keys| {
                calls.set(calls.get() + 1);
                if calls.get() == 1 {
                    allowed.set(false);
                    return 2;
                }
                assert!(!allowed.get());
                let releases: Vec<_> = keys
                    .iter()
                    .map(|input| {
                        let key = unsafe { input.Anonymous.ki };
                        assert_eq!(key.dwFlags, super::KEYEVENTF_SCANCODE | super::KEYEVENTF_KEYUP);
                        key.wScan
                    })
                    .collect();
                assert_eq!(releases, [0x1e, 0x2a]);
                keys.len()
            });
        },
    );
    assert_eq!(calls.get(), 2);
}
