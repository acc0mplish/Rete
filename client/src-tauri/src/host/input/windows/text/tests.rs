use super::*;
use crate::host::input::windows::INJECTED;
use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetKeyboardLayoutList, INPUT_KEYBOARD};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, RegisterClassW, UnregisterClassW,
    WNDCLASSW, WS_CHILD, WS_POPUP,
};
use windows::core::{PCWSTR, w};

// Use a hidden window tree and put only its handles in the mocked foreground information. Do not activate any window or inject input on the local machine.
#[test]
fn only_the_focused_console_or_its_child_gets_scan_codes() {
    unsafe extern "system" fn proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
        unsafe { DefWindowProcW(hwnd, msg, w, l) }
    }
    unsafe {
        let mks = w!("MKSEmbedded");
        let class = WNDCLASSW {
            lpszClassName: mks,
            lpfnWndProc: Some(proc),
            ..Default::default()
        };
        assert_ne!(RegisterClassW(&class), 0);
        let create = |class: PCWSTR, parent: Option<HWND>| {
            CreateWindowExW(
                Default::default(),
                class,
                w!("VMware Workstation"),
                if parent.is_some() { WS_CHILD } else { WS_POPUP },
                0,
                0,
                10,
                10,
                parent,
                None,
                None,
                None,
            )
            .unwrap()
        };
        let frame = create(w!("Static"), None);
        let edit = create(w!("Edit"), Some(frame));
        let console = create(mks, Some(frame));
        let child = create(w!("Static"), Some(console));
        let mut gui = GUITHREADINFO {
            hwndActive: frame,
            ..Default::default()
        };
        for w in [HWND::default(), frame, edit] {
            gui.hwndFocus = w;
            assert_eq!(console_in(&gui), None);
        }
        for w in [console, child] {
            gui.hwndFocus = w;
            assert_eq!(console_in(&gui), Some(w));
        }
        gui.flags = GUI_INMENUMODE;
        assert_eq!(console_in(&gui), None);
        DestroyWindow(frame).unwrap();
        UnregisterClassW(mks, None).unwrap();
    }
}

fn keys(batch: &[INPUT]) -> Vec<(u16, bool)> {
    batch
        .iter()
        .map(|input| {
            assert_eq!(input.r#type, INPUT_KEYBOARD);
            let key = unsafe { input.Anonymous.ki };
            assert_eq!((key.wVk.0, key.dwExtraInfo), (0, INJECTED));
            assert_eq!(key.dwFlags & !KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE);
            (key.wScan, key.dwFlags.contains(KEYEVENTF_KEYUP))
        })
        .collect()
}

#[test]
fn workstation_text_uses_real_layout_and_balanced_keys() {
    // Do not install or switch local keyboard layouts. Verify the #340 sample using an already loaded US English or Simplified Chinese layout.
    let mut layouts = [HKL::default(); 64];
    let n = unsafe { GetKeyboardLayoutList(Some(&mut layouts)) } as usize;
    let Some(&layout) = layouts[..n]
        .iter()
        .find(|k| matches!(k.0 as usize, 0x04090409 | 0x08040804))
    else {
        eprintln!("no US/Chinese keyboard layout loaded");
        return;
    };
    let batch = scan_codes("ReteText123", |unit| stroke(unit, layout, false)).unwrap();
    let expected = [
        0x2a, 0x1e, 0x17, 0x13, 0x23, 0x1e, 0x31, 0x20, 0x2a, 0x14, 0x12, 0x2d, 0x14, 0x02,
        0x03, 0x04,
    ];
    let actual = keys(&batch);
    assert_eq!(
        actual
            .iter()
            .filter_map(|&(sc, up)| (!up).then_some(sc))
            .collect::<Vec<_>>(),
        expected
    );
    let mut down = Vec::new();
    for (sc, up) in actual {
        if up {
            assert_eq!(down.pop(), Some(sc));
        } else {
            down.push(sc);
        }
    }
    assert!(down.is_empty());
    assert_eq!(stroke(b'A'.into(), layout, true), Some((0x1e, false)));
    assert_eq!(stroke(b'a'.into(), layout, true), Some((0x1e, true)));
    assert_eq!(stroke(b'!'.into(), layout, true), Some((0x02, true)));
}

#[test]
fn unsupported_text_does_not_type_a_prefix_or_control_keys() {
    for text in ["a\u{4e2d}", "a🌱", "a\n", "a\r", "a\t", "a\u{1b}"] {
        assert!(scan_codes(text, |unit| (unit < 128).then_some((0x1e, false))).is_none());
    }
    let text = "A\u{4e2d}\u{6587}🌱";
    let batch = unicode(text);
    assert_eq!(batch.len(), text.encode_utf16().count() * 2);
    for (pair, unit) in batch.as_chunks::<2>().0.iter().zip(text.encode_utf16()) {
        for (input, flags) in pair
            .iter()
            .zip([KEYEVENTF_UNICODE, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP])
        {
            let k = unsafe { input.Anonymous.ki };
            assert_eq!(
                (k.wVk.0, k.wScan, k.dwFlags, k.dwExtraInfo),
                (0, unit, flags, INJECTED)
            );
        }
    }
}

#[test]
fn partial_injection_releases_only_our_unpaired_presses() {
    let batch = scan_codes("AA", |_| Some((0x1e, true))).unwrap();
    for n in 0..=batch.len() {
        let mut calls = Vec::new();
        send_keys(&batch, |keys_to_send| {
            calls.push(keys(keys_to_send));
            if calls.len() == 1 {
                n
            } else {
                keys_to_send.len()
            }
        });
        let expected = match n % 4 {
            0 => vec![],
            2 => vec![vec![(0x1e, true), (0x2a, true)]],
            _ => vec![vec![(0x2a, true)]],
        };
        assert_eq!(&calls[1..], &expected);
    }
}
