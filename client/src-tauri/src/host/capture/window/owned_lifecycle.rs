#[test]
#[ignore = "requires an isolated interactive Windows desktop, WGC and RETE_OWNED_WGC_LAB=synthetic-v1"]
fn window_capture_owned_same_title_lifecycle() {
    use crate::host::capture::FrameSlot;
    use std::ffi::OsStr;
    use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;

    assert!(
        std::env::var_os("RETE_OWNED_WGC_LAB").as_deref() == Some(OsStr::new("synthetic-v1")),
        "requires RETE_OWNED_WGC_LAB=synthetic-v1"
    );
    let pid = std::process::id();
    let mut session = 0;
    assert!(
        !crate::winsvc::is_agent()
            && !std::env::args_os().any(|arg| arg == "--service" || arg == "--agent")
            && unsafe { ProcessIdToSessionId(pid, &mut session) }.is_ok()
            && session != 0,
        "requires an interactive test process outside service and agent modes"
    );
    assert!(desktop::user_desktop(), "requires the unlocked user desktop");
    assert!(supported(), "requires Windows Graphics Capture support");

    static EXPECTED_GPU: std::sync::OnceLock<bool> = std::sync::OnceLock::new();

    {
        let runtime = match Runtime::init() {
            Ok(runtime) => runtime,
            Err(_) => panic!("D3D_RUNTIME_FAILED"),
        };
        let probe = match WindowSource::open(None) {
            Ok(probe) => probe,
            Err(error) => match d3d_source_stage(&error) {
                Some("D3D_DEVICE_FAILED") => panic!("D3D_DEVICE_FAILED"),
                Some("D3D_DEVICE_NULL") => panic!("D3D_DEVICE_NULL"),
                Some("D3D_CONTEXT_NULL") => panic!("D3D_CONTEXT_NULL"),
                Some("D3D_VIDEO_UNAVAILABLE") => panic!("D3D_VIDEO_UNAVAILABLE"),
                Some("D3D_MULTITHREAD_FAILED") => panic!("D3D_MULTITHREAD_FAILED"),
                Some("D3D_ADAPTER_DESC_FAILED") => panic!("D3D_ADAPTER_DESC_FAILED"),
                _ => panic!("D3D_SOURCE_FAILED"),
            },
        };
        let dxgi: IDXGIDevice = match probe.device().cast::<IDXGIDevice>() {
            Ok(dxgi) => dxgi,
            Err(_) => panic!("D3D_DXGI_FAILED"),
        };
        let device =
            match unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }
                .and_then(|inspectable| inspectable.cast::<IDirect3DDevice>())
            {
                Ok(device) => device,
                Err(_) => panic!("D3D_WINRT_FAILED"),
            };
        let expected_gpu = expected_video_storage();
        assert_eq!(
            probe.is_gpu(),
            expected_gpu,
            "WindowSource::open(None) must match independent D3D11 video storage"
        );
        let _ = EXPECTED_GPU.set(expected_gpu);
        drop(device);
        drop(dxgi);
        drop(probe);
        drop(runtime);
    }

    const TICK: Duration = Duration::from_millis(25);
    const FRAME_LIMIT: Duration = Duration::from_secs(5);
    const QUIET: Duration = Duration::from_secs(1);

    fn pump_owned(windows: &[&TestWindow]) {
        for window in windows {
            for _ in 0..32 {
                let mut msg = MSG::default();
                unsafe {
                    if !PeekMessageW(&mut msg, Some(window.0), 0, 0, PM_REMOVE).as_bool() {
                        break;
                    }
                    DispatchMessageW(&msg);
                }
            }
        }
    }

    fn assert_color(frame: &Frame, white: bool) {
        let expected_gpu = *EXPECTED_GPU.get().expect("preflight");
        assert_eq!(frame.gpu.is_some(), expected_gpu);
        assert_eq!((frame.width, frame.height), (320, 240));
        let pixels = frame.pixels().expect("read owned window frame");
        assert_eq!(pixels.len(), 320 * 240 * 4);
        assert!(
            pixels.chunks_exact(4).all(|pixel| {
                let opaque = pixel[3] == 255;
                let colored = pixel[..3]
                    .iter()
                    .all(|&value| if white { value > 230 } else { value < 25 });
                opaque && colored
            }),
            "unexpected owned window color (white={white})"
        );
    }

    fn expect_color(target: &Target, slot: &FrameSlot, windows: &[&TestWindow], white: bool) {
        let deadline = Instant::now() + FRAME_LIMIT;
        while Instant::now() < deadline {
            pump_owned(windows);
            slot.wait_change(0, 0, TICK, false);
            if target.frames.failed() {
                if white {
                    panic!("FIRST_WHITE_FAILED");
                } else {
                    panic!("SECOND_BLACK_FAILED");
                }
            }
            if target.frames.retired() {
                if white {
                    panic!("FIRST_WHITE_RETIRED");
                } else {
                    panic!("SECOND_BLACK_RETIRED");
                }
            }
            if let Some((_, frame)) = slot.try_newer(0, false) {
                assert_color(&frame, white);
                return;
            }
        }
        if white {
            panic!("FIRST_WHITE_NO_FRAME");
        } else {
            panic!("SECOND_BLACK_NO_FRAME");
        }
    }

    fn expect_newer(slot: &FrameSlot, mut seq: u64, windows: &[&TestWindow], white: bool) -> u64 {
        let deadline = Instant::now() + FRAME_LIMIT;
        while Instant::now() < deadline {
            pump_owned(windows);
            // Repaint every tick to resist the default WM_PAINT erasing the synthetic STATIC.
            windows[0].repaint(white);
            slot.wait_change(seq, 0, TICK, false);
            if let Some((next, frame)) = slot.try_newer(seq, false) {
                assert!(next > seq, "frame sequence did not advance");
                // A delayed older buffer may publish first; skip it without resetting the deadline.
                if previous_color(&frame, !white) {
                    seq = next;
                    continue;
                }
                assert_color(&frame, white);
                return next;
            }
        }
        panic!("no newer owned window frame (white={white})");
    }

    // Reports whether the frame is a valid opaque capture of the opposite solid color.
    fn previous_color(frame: &Frame, white: bool) -> bool {
        let expected_gpu = *EXPECTED_GPU.get().expect("preflight");
        frame.gpu.is_some() == expected_gpu
            && (frame.width, frame.height) == (320, 240)
            && frame.pixels().map_or(false, |pixels| {
                pixels.len() == 320 * 240 * 4
                    && !pixels.is_empty()
                    && pixels.chunks_exact(4).all(|pixel| {
                        let opaque = pixel[3] == 255;
                        let colored = pixel[..3]
                            .iter()
                            .all(|&value| if white { value > 230 } else { value < 25 });
                        opaque && colored
                    })
            })
    }

    fn retired_baseline(target: &Target, slot: &FrameSlot, black: &TestWindow) -> u64 {
        let deadline = Instant::now() + FRAME_LIMIT;
        let (initial, frame) = slot.try_newer(0, false).expect("last white frame");
        assert_color(&frame, true);
        let mut seq = initial;
        let mut stable_since = Instant::now();
        while Instant::now() < deadline {
            pump_owned(&[black]);
            slot.wait_change(seq, 0, TICK, false);
            // The single producer can have one committed copy pending publication.
            if let Some((next, frame)) = slot.try_newer(seq, false) {
                assert_eq!(next, initial + 1, "multiple frames after destruction");
                assert_color(&frame, true);
                seq = next;
                stable_since = Instant::now();
            }
            // state() itself retires an invisible window. Observe capture retirement first.
            if !target.frames.retired() {
                stable_since = Instant::now();
            } else if stable_since.elapsed() >= Duration::from_millis(250) {
                assert!(!target.ready());
                assert_eq!(target.state(), ApplicationState::Closed);
                return seq;
            }
        }
        panic!("capture did not retire and settle");
    }

    fn expect_quiet(slot: &FrameSlot, seq: u64, windows: &[&TestWindow]) {
        let deadline = Instant::now() + QUIET;
        while Instant::now() < deadline {
            pump_owned(windows);
            slot.wait_change(seq, 0, TICK, false);
            assert!(
                slot.try_newer(seq, false).is_none(),
                "closed stream published a frame"
            );
        }
    }

    dpi_aware(|| {
        let white = TestWindow::new(6);
        let white_window = Window::identify(white.0);
        assert!(white_window.pid == pid);
        let target = Target::new(white_window, 1);
        pump_owned(&[&white]);
        white.repaint(true);
        let center = target
            .point(0.5, 0.5)
            .expect("the owned white window must accept the center hit");
        assert_eq!((center.x, center.y), (210, 170));

        let black = TestWindow::new(4);
        let black_window = Window::identify(black.0);
        assert!(black_window.pid == pid);
        pump_owned(&[&white, &black]);
        black.repaint(false);
        let top = unsafe { GetAncestor(WindowFromPoint(POINT { x: 210, y: 170 }), GA_ROOT) };
        assert!(top == black.0, "the owned black window must occlude the center");
        assert!(
            target.point(0.5, 0.5).is_none(),
            "overlap must refuse the hit"
        );
        let old = Source::Window(target.clone()).subscribe(30, 0, false);
        expect_color(&target, old.slot(), &[&white, &black], true);
        assert!(target.ready());

        drop(white);
        let closed_seq = retired_baseline(&target, old.slot(), &black);
        black.repaint(false);
        expect_quiet(old.slot(), closed_seq, &[&black]);
        assert!(
            !target.ready(),
            "closing the selected window must clear readiness"
        );
        assert_eq!(target.state(), ApplicationState::Closed);

        let replacement = TestWindow::new(6);
        assert!(Window::identify(replacement.0).pid == pid);
        pump_owned(&[&black, &replacement]);
        replacement.repaint(true);
        black.repaint(false);
        expect_quiet(old.slot(), closed_seq, &[&black, &replacement]);
        assert_eq!(target.state(), ApplicationState::Closed);
        assert!(!target.ready());

        let fresh = Target::new(black_window, 2);
        assert_ne!(fresh.source, target.source);
        assert!(!fresh.ready());
        let new = Source::Window(fresh.clone()).subscribe(30, 0, false);
        assert!(!std::ptr::eq(old.slot(), new.slot()));
        expect_color(&fresh, new.slot(), &[&black, &replacement], false);
        assert!(fresh.ready());
        let (baseline_seq, frame) = new
            .slot()
            .try_newer(0, false)
            .expect("black baseline frame from the new target");
        assert_color(&frame, false);
        black.repaint(true);
        let lit_seq = expect_newer(new.slot(), baseline_seq, &[&black, &replacement], true);
        assert!(lit_seq > baseline_seq, "white repaint must advance the frame");
        black.repaint(false);
        let back_seq = expect_newer(new.slot(), lit_seq, &[&black, &replacement], false);
        assert!(back_seq > lit_seq, "black repaint must advance the frame");
        assert!(old.slot().try_newer(closed_seq, false).is_none());
        assert_eq!(target.state(), ApplicationState::Closed);
        assert!(!target.ready());

        // The hub holds weak references. After unsubscribe, only capture loops can
        // retain these slots, including while dropping their WGC streams.
        let old_worker = Arc::downgrade(&old.shared);
        let new_worker = Arc::downgrade(&new.shared);
        drop(old);
        drop(new);
        let deadline = Instant::now() + FRAME_LIMIT;
        while Instant::now() < deadline {
            if old_worker.strong_count() == 0 && new_worker.strong_count() == 0 {
                return;
            }
            pump_owned(&[&black, &replacement]);
            std::thread::sleep(TICK);
        }
        panic!("capture workers did not release both slots");
    });
}

fn d3d_source_stage(error: &anyhow::Error) -> Option<&'static str> {
    for context in error.chain() {
        match context.to_string().as_str() {
            "D3D11CreateDevice" => return Some("D3D_DEVICE_FAILED"),
            "D3D11 device is null" => return Some("D3D_DEVICE_NULL"),
            "D3D11 context is null" => return Some("D3D_CONTEXT_NULL"),
            "the device has no video support" => return Some("D3D_VIDEO_UNAVAILABLE"),
            "ID3D11Multithread" => return Some("D3D_MULTITHREAD_FAILED"),
            "IDXGIAdapter::GetDesc" => return Some("D3D_ADAPTER_DESC_FAILED"),
            _ => {}
        }
    }
    None
}

#[test]
fn d3d_source_stage_maps_exact_context_only() {
    let cases = [
        ("D3D11CreateDevice", Some("D3D_DEVICE_FAILED")),
        ("D3D11 device is null", Some("D3D_DEVICE_NULL")),
        ("D3D11 context is null", Some("D3D_CONTEXT_NULL")),
        ("the device has no video support", Some("D3D_VIDEO_UNAVAILABLE")),
        ("ID3D11Multithread", Some("D3D_MULTITHREAD_FAILED")),
        ("IDXGIAdapter::GetDesc", Some("D3D_ADAPTER_DESC_FAILED")),
    ];
    for (context, expected) in cases {
        let error = anyhow::Error::msg("root").context(context);
        assert_eq!(d3d_source_stage(&error), expected, "{context}");
    }
    let nested = anyhow::Error::msg("D3D11CreateDevice").context("outer failure");
    assert_eq!(d3d_source_stage(&nested), Some("D3D_DEVICE_FAILED"));
    let unknown = anyhow::Error::msg("root").context("unknown context");
    assert_eq!(d3d_source_stage(&unknown), None);
    for near in ["D3D11CreateDevice: ", " D3D11CreateDevice", "d3d11createdevice", "ID3D11MultithreadX"] {
        let error = anyhow::Error::msg("root").context(near);
        assert_eq!(d3d_source_stage(&error), None, "{near}");
    }
}
