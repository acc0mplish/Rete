//! #179 Phase A test fixture: paired GPU zero-copy vs forced-memory H.264 Media Foundation
//! measurement.
//!
//! Run alone in a dedicated process (process-wide CPU counters must not include other tests),
//! executing exactly one test with the explicit synthetic lab opt-in:
//! `RETE_GPU_PAIR_LAB=synthetic-v1 cargo test --lib host::encoder::mf::gpu_hardware::paired_h264_mf_gpu_vs_forced_memory --ignored --exact --test-threads=1 --nocapture`
//!
//! The single ignored test below requires `RETE_GPU_PAIR_LAB=synthetic-v1`, requires all four
//! resolution combinations (1080p/4K native and 720p/1080p downscaled), excludes initial setup
//! and separate per-arm warmup from measurement, interleaves arm order within a matched
//! dimensions/source/adapter/MFT pair, and prints fixed, non-secret, structured per-arm observed
//! totals. `tests_executed` is printed as `unavailable` (no hardcoded execution proof). Synthetic
//! setup uploads are outside timing and counted only after a successful update plus event-query
//! fence; they are reported separately from instrumented event counts. Metrics the app fixture
//! cannot observe (`app_upload_coverage`, `mft_internal_upload`, `drops`, `idle_activity`) are
//! printed as `unavailable`, never inferred as zero.

use std::cell::RefCell;

use openh264::decoder::Decoder;
use openh264::formats::YUVSource;
use windows::Win32::Foundation::FILETIME;
use windows::Win32::Graphics::Direct3D11::{D3D11_QUERY_DESC, D3D11_QUERY_EVENT};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_ERROR_NOT_FOUND, IDXGIAdapter1,
    IDXGIFactory1,
};
use windows::Win32::Media::MediaFoundation::IMFSample;
use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};

use super::super::gpu_probe::{Format, Sample, Traffic, Trial};
use super::super::{Encoder, gpu_events, gpu_probe};
use super::*;
use crate::host::capture::Frame;

#[cfg(test)]
#[path = "gpu_picture_tests.rs"]
mod gpu_picture_tests;

const ENV_NAME: &str = "RETE_GPU_PAIR_LAB";
const ENV_VALUE: &str = "synthetic-v1";
const ANONYMOUS_ENCODER_NAME: &str = "Synthetic H264";
const FPS: u8 = 30;
const KBPS: u32 = 8_000;
const WARMUP_FRAMES: u32 = 2;
const MEASURED_FRAMES: usize = 50;
const WARMUP_BASE: u32 = 1_000;
const QUERY_TIMEOUT: Duration = Duration::from_secs(2);

type Verdict = std::result::Result<(), &'static str>;

/// All four required resolution combinations (1080p/4K native and 720p/1080p downscaled).
/// The 720p downscale is covered from both 1080p and 4K sources; every listed combination is
/// required to be confirmed by a matched pair.
const COMBOS: [(&str, (u32, u32), (u32, u32)); 5] = [
    ("1080p_native", (1920, 1080), (1920, 1080)),
    ("4k_native", (3840, 2160), (3840, 2160)),
    ("1080p_to_720p_downscaled", (1920, 1080), (1280, 720)),
    ("4k_to_720p_downscaled", (3840, 2160), (1280, 720)),
    ("4k_to_1080p_downscaled", (3840, 2160), (1920, 1080)),
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum Arm {
    Gpu,
    ForcedMemory,
}

/// The two identifiers that must be present and identical on both arms.
#[derive(Clone, Copy, PartialEq, Eq)]
struct MatchKey {
    luid: u64,
    clsid: u128,
}

fn guid_u128(g: GUID) -> u128 {
    (u128::from(g.data1) << 96)
        | (u128::from(g.data2) << 80)
        | (u128::from(g.data3) << 64)
        | u128::from(u64::from_be_bytes(g.data4))
}

/// LUID from the activation's `UINT64` attribute, or from an exact length-8 blob attribute,
/// matching how `mf.rs` activates the encoder. Missing/malformed LUIDs reject the activation.
fn activation_luid(activate: &IMFActivate) -> Option<u64> {
    unsafe {
        if let Ok(luid) = activate.GetUINT64(&MFT_ENUM_ADAPTER_LUID) {
            return Some(luid);
        }
        if activate.GetBlobSize(&MFT_ENUM_ADAPTER_LUID).ok()? != 8 {
            return None;
        }
        let mut blob = [0u8; 8];
        activate
            .GetBlob(&MFT_ENUM_ADAPTER_LUID, &mut blob, None)
            .ok()?;
        Some(u64::from_le_bytes(blob))
    }
}

fn activation_key(activate: &IMFActivate, expected_luid: u64) -> Option<MatchKey> {
    let luid = activation_luid(activate)?;
    if luid != expected_luid {
        return None;
    }
    let clsid = unsafe { activate.GetGUID(&MFT_TRANSFORM_CLSID_Attribute) }.ok()?;
    Some(MatchKey {
        luid,
        clsid: guid_u128(clsid),
    })
}

#[derive(Clone, Copy)]
enum OpenFailure {
    EnumUnavailable,
    AdapterMismatch,
    GpuConversionInit,
    EncoderInit,
}

impl OpenFailure {
    fn status(self) -> ArmStatus {
        match self {
            OpenFailure::EnumUnavailable
            | OpenFailure::GpuConversionInit
            | OpenFailure::EncoderInit => ArmStatus::Unsupported,
            OpenFailure::AdapterMismatch => ArmStatus::Failed,
        }
    }

    fn reason(self) -> &'static str {
        match self {
            OpenFailure::EnumUnavailable => "enum_unavailable",
            OpenFailure::AdapterMismatch => "adapter_mismatch",
            OpenFailure::GpuConversionInit => "gpu_conversion_init",
            OpenFailure::EncoderInit => "encoder_init",
        }
    }
}

/// Opens one arm from a fresh `enum_mfts(H264, Some(luid))` enumeration, matching the exact
/// activation LUID and CLSID. No global fallback; failures name a fixed anonymous stage.
fn open_arm(
    key: MatchKey,
    gpu_frame: &GpuFrame,
    out_w: u32,
    out_h: u32,
    arm: Arm,
) -> std::result::Result<MfEncoder, OpenFailure> {
    let activates =
        enum_mfts(Codec::H264, Some(key.luid)).map_err(|_| OpenFailure::EnumUnavailable)?;
    let mut chosen = None;
    for activate in activates {
        if let Some(found) = activation_key(&activate, key.luid)
            && found == key
        {
            chosen = Some(activate);
            break;
        }
    }
    let activate = chosen.ok_or(OpenFailure::AdapterMismatch)?;
    let (gpu, first) = match arm {
        Arm::Gpu => (
            Some(
                GpuInput::new(gpu_frame, out_w, out_h, FPS)
                    .map_err(|_| OpenFailure::GpuConversionInit)?,
            ),
            Some(gpu_frame),
        ),
        Arm::ForcedMemory => (None, None),
    };
    let encoder = unsafe {
        MfEncoder::open(
            activate,
            ANONYMOUS_ENCODER_NAME,
            Codec::H264,
            out_w,
            out_h,
            FPS,
            KBPS,
            gpu,
            first,
        )
    }
    .map_err(|_| OpenFailure::EncoderInit)?;
    Ok(encoder)
}

/// Wraps the chosen `MfEncoder` in the original encoder pipeline, explicitly selecting the GPU
/// zero-copy or the forced-memory path.
fn wrap_encoder(inner: MfEncoder, gpu: bool, src_w: u32, src_h: u32, source_id: u64) -> Encoder {
    let inner: Box<dyn VideoEncoder> = Box::new(inner);
    Encoder {
        inner,
        resizers: (0..super::super::resize_threads())
            .map(|_| fast_image_resize::Resizer::new())
            .collect(),
        scaled: Vec::new(),
        src_w,
        src_h,
        fps: FPS,
        max_short: 0,
        codec: Codec::H264,
        riv_decoders: riv_hybrid::VideoSet::from_bits(0),
        source: Some(source_id),
        gpu,
    }
}

/// Strict local adapter enumeration: only `DXGI_ERROR_NOT_FOUND` ends the list; factory,
/// enumeration and descriptor failures fail closed. Only software adapters are excluded
/// (unnamed adapters are kept), and no adapter identifiers appear in failures.
fn strict_hardware_adapters() -> std::result::Result<Vec<IDXGIAdapter1>, &'static str> {
    unsafe {
        let factory: IDXGIFactory1 =
            CreateDXGIFactory1().map_err(|_| "dxgi_factory_unavailable")?;
        let mut adapters = Vec::new();
        let mut index = 0u32;
        loop {
            match factory.EnumAdapters1(index) {
                Ok(adapter) => {
                    let desc = adapter
                        .GetDesc1()
                        .map_err(|_| "adapter_descriptor_unavailable")?;
                    if desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 == 0 {
                        adapters.push(adapter);
                    }
                }
                Err(err) if err.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(_) => return Err("adapter_enumeration_failed"),
            }
            index = index.checked_add(1).ok_or("adapter_enumeration_overflow")?;
        }
        Ok(adapters)
    }
}

/// Owned synthetic, time-varying, opaque BGRA SDR frame.
fn fill_synthetic(bgra: &mut [u8], w: u32, h: u32, frame_index: u32) {
    let expected = (w as usize)
        .checked_mul(h as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .expect("synthetic frame dimensions overflow");
    assert_eq!(bgra.len(), expected, "synthetic frame buffer size mismatch");
    let row_len = w as usize * 4;
    for (y, row) in bgra.chunks_exact_mut(row_len).enumerate() {
        let y = y as u32;
        for (x, px) in row.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let x = x as u32;
            px[0] = x
                .wrapping_mul(3)
                .wrapping_add(y.wrapping_mul(5))
                .wrapping_add(frame_index.wrapping_mul(17)) as u8;
            px[1] = y
                .wrapping_mul(2)
                .wrapping_add(x.wrapping_mul(7))
                .wrapping_add(frame_index.wrapping_mul(13)) as u8;
            px[2] = (x ^ y).wrapping_add(frame_index.wrapping_mul(29)) as u8;
            px[3] = 255;
        }
    }
}

/// Fresh upload of the synthetic frame to the owned D3D11 texture, outside any timing/capture.
/// After the upload, a D3D11 event query is ended, flushed and polled (no frame readback) so
/// the texture is complete before timing or submission begins.
fn upload_frame(source: &D3dSource, gpu_frame: &GpuFrame, bgra: &[u8], w: u32) -> Result<()> {
    unsafe {
        source.context().UpdateSubresource(
            gpu_frame.texture(),
            0,
            None,
            bgra.as_ptr().cast(),
            w * 4,
            0,
        );
        let desc = D3D11_QUERY_DESC {
            Query: D3D11_QUERY_EVENT,
            MiscFlags: 0,
        };
        let mut query = None;
        source
            .device()
            .CreateQuery(&desc, Some(&mut query))
            .map_err(|_| anyhow!("D3D11_QUERY_EVENT creation failed"))?;
        let query = query.ok_or_else(|| anyhow!("D3D11_QUERY_EVENT unavailable"))?;
        let context = source.context();
        context.End(&query);
        context.Flush();
        let mut completed: u32 = 0;
        let deadline = Instant::now() + QUERY_TIMEOUT;
        loop {
            match context.GetData(
                &query,
                Some((&mut completed as *mut u32).cast()),
                4,
                0,
            ) {
                Ok(()) if completed == 1 => break,
                Ok(()) => {}
                Err(_) => return Err(anyhow!("D3D11_QUERY_EVENT poll failed")),
            }
            if Instant::now() >= deadline {
                return Err(anyhow!("D3D11_QUERY_EVENT poll timed out"));
            }
            std::thread::yield_now();
        }
    }
    Ok(())
}

/// Actual process CPU time (kernel + user) in 100 ns units.
/// `GetProcessTimes` in windows 0.62.2 returns `windows_core::Result<()>`.
fn process_cpu_100ns() -> Result<u64> {
    let mut creation = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    let mut exit = creation;
    let mut kernel = creation;
    let mut user = creation;
    let call = unsafe {
        GetProcessTimes(
            GetCurrentProcess(),
            &mut creation,
            &mut exit,
            &mut kernel,
            &mut user,
        )
    };
    call.map_err(|_| anyhow!("GetProcessTimes failed"))?;
    let ticks = |t: FILETIME| ((t.dwHighDateTime as u64) << 32) | u64::from(t.dwLowDateTime);
    ticks(kernel)
        .checked_add(ticks(user))
        .ok_or_else(|| anyhow!("process CPU time overflow"))
}

thread_local! {
    static TIMESTAMP_TRACKER: RefCell<Option<TimestampTracker>> = RefCell::new(None);
}

#[derive(Clone, Copy, Default)]
struct TimestampTracker {
    inputs: u32,
    outputs: u32,
    input_ts: Option<i64>,
    output_ts: Option<i64>,
    invalid: bool,
    output_format_invalid: bool,
}

impl TimestampTracker {
    fn output_verdict(&self) -> Verdict {
        if self.output_format_invalid {
            return Err("output_format");
        }
        if self.invalid {
            return Err("timestamp_missing");
        }
        if self.inputs == 0 || self.outputs == 0 {
            return Err("timestamp_unpaired");
        }
        if self.inputs != 1 || self.outputs != 1 {
            return Err("timestamp_multiple");
        }
        if self.input_ts != self.output_ts {
            return Err("timestamp_mismatch");
        }
        Ok(())
    }

    fn no_output_verdict(&self) -> Verdict {
        if self.invalid || self.input_ts.is_none() {
            return Err("timestamp_missing");
        }
        if self.inputs != 1 || self.outputs != 0 {
            return Err(if self.inputs > 1 || self.outputs > 1 {
                "timestamp_multiple"
            } else {
                "timestamp_unpaired"
            });
        }
        Ok(())
    }
}

struct TimestampScope;

impl TimestampScope {
    fn begin() -> Self {
        TIMESTAMP_TRACKER.with(|slot| *slot.borrow_mut() = Some(TimestampTracker::default()));
        Self
    }

    fn finish(self) -> TimestampTracker {
        TIMESTAMP_TRACKER
            .with(|slot| slot.borrow_mut().take())
            .unwrap_or(TimestampTracker {
                invalid: true,
                ..TimestampTracker::default()
            })
    }
}

impl Drop for TimestampScope {
    fn drop(&mut self) {
        TIMESTAMP_TRACKER.with(|slot| {
            *slot.borrow_mut() = None;
        });
    }
}

#[allow(dead_code)]
fn note_timestamp(sample: &IMFSample, input: bool) {
    TIMESTAMP_TRACKER.with(|slot| {
        let mut slot = slot.borrow_mut();
        let Some(tracker) = slot.as_mut() else {
            return;
        };
        match unsafe { sample.GetSampleTime() } {
            Ok(time) => {
                if input {
                    tracker.inputs = tracker.inputs.saturating_add(1);
                    if tracker.input_ts.is_none() {
                        tracker.input_ts = Some(time);
                    }
                } else {
                    tracker.outputs = tracker.outputs.saturating_add(1);
                    if tracker.output_ts.is_none() {
                        tracker.output_ts = Some(time);
                    }
                }
            }
            Err(_) => tracker.invalid = true,
        }
    });
}

/// Records the submitted input sample timestamp only while a measured/warmup attempt is active.
#[allow(dead_code)]
pub(super) fn note_input(sample: &IMFSample) {
    note_timestamp(sample, true);
}

/// Records the read output sample timestamp and verifies the current output media type only
/// while a measured/warmup attempt is active. A missing/unreadable output type, a subtype other
/// than H.264, or a frame size other than `w` x `h` fails closed.
#[allow(dead_code)]
pub(super) fn note_output(sample: &IMFSample, transform: &IMFTransform, w: u32, h: u32) {
    TIMESTAMP_TRACKER.with(|slot| {
        let mut slot = slot.borrow_mut();
        let Some(tracker) = slot.as_mut() else {
            return;
        };
        let output_matches = unsafe {
            match transform.GetOutputCurrentType(0) {
                Ok(ty) => match (ty.GetGUID(&MF_MT_SUBTYPE), ty.GetUINT64(&MF_MT_FRAME_SIZE)) {
                    (Ok(subtype), Ok(size)) => {
                        subtype == MFVideoFormat_H264 && size == pack(w, h)
                    }
                    _ => false,
                },
                Err(_) => false,
            }
        };
        if !output_matches {
            tracker.output_format_invalid = true;
        }
        match unsafe { sample.GetSampleTime() } {
            Ok(time) => {
                tracker.outputs = tracker.outputs.saturating_add(1);
                if tracker.output_ts.is_none() {
                    tracker.output_ts = Some(time);
                }
            }
            Err(_) => tracker.invalid = true,
        }
    });
}

/// Structural Annex-B guard for exactly one complete-looking H.264 picture. This does not
/// prove decodability: it requires 3/4-byte start codes with no leading garbage, clear
/// forbidden bits, a single type 1 or 5 VCL NAL whose first payload bit is set
/// (`first_mb_in_slice == 0`) and whose payload has at least three meaningful bytes after
/// stripping trailing zeros, rejects partitions/reserved types and extra VCL NALs, and fails
/// closed on malformed tails such as a start code without a NAL header.
fn h264_output_has_vcl(data: &[u8]) -> bool {
    let mut pos = 0usize;
    let mut vcl_seen = false;
    while pos < data.len() {
        // `00 00 00 01` is checked before `00 00 01`; any leading garbage is rejected.
        let sc_len = if data[pos..].starts_with(&[0, 0, 0, 1]) {
            4
        } else if data[pos..].starts_with(&[0, 0, 1]) {
            3
        } else {
            return false;
        };
        let nal_start = match pos.checked_add(sc_len) {
            Some(index) if index < data.len() => index,
            _ => return false,
        };
        let header = data[nal_start];
        if header & 0x80 != 0 {
            return false; // forbidden_zero_bit
        }
        let nal_type = header & 0x1f;
        let body_start = nal_start + 1;
        // Emulation prevention keeps `00 00 01` out of a NAL body, so the first match ends it.
        let mut next_start = None;
        let mut i = body_start;
        while i + 2 < data.len() {
            if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
                next_start = Some(i);
                break;
            }
            i += 1;
        }
        let body_end = next_start.unwrap_or(data.len());
        // Strip trailing zeros (trailing_zero_8bits and the zero of a 4-byte start code).
        let mut meaningful_end = body_end;
        while meaningful_end > body_start && data[meaningful_end - 1] == 0 {
            meaningful_end -= 1;
        }
        let payload = &data[body_start..meaningful_end];
        match nal_type {
            // Unsupported data partitions are rejected.
            2 | 3 | 4 => return false,
            // Exactly one complete-looking type 1 (non-IDR) or 5 (IDR) picture.
            1 | 5 => {
                if vcl_seen {
                    return false; // extra VCL NAL (second picture or slice)
                }
                vcl_seen = true;
                // first_mb_in_slice == 0 is ue(v) "1": the first payload bit must be set.
                if payload.len() < 3 || payload[0] & 0x80 == 0 {
                    return false;
                }
            }
            // Non-VCL types that may legitimately appear around a picture.
            6..=12 => {}
            // Unspecified (0) and reserved/extended video NAL types are rejected.
            _ => return false,
        }
        match next_start {
            Some(j) => {
                // A zero right before `00 00 01` is the leading byte of a 4-byte start code.
                let next_pos = if j > body_start && data[j - 1] == 0 {
                    j - 1
                } else {
                    j
                };
                if next_pos <= pos {
                    return false; // defensive guard: parsing must always advance
                }
                pos = next_pos;
            }
            None => pos = data.len(),
        }
    }
    vcl_seen
}

/// Decodes one H.264 output with the arm's persistent decoder. Exactly one picture must be
/// emitted with the expected dimensions and no delayed picture may remain. Test-only and
/// always called outside timing and GPU event capture.
fn decode_h264_output(decoder: &mut Decoder, data: &[u8], out_w: u32, out_h: u32) -> Verdict {
    let dimensions = match decoder.decode(data) {
        Ok(Some(image)) => image.dimensions(),
        Ok(None) | Err(_) => return Err("decode"),
    };
    if dimensions != (out_w as usize, out_h as usize) {
        return Err("decode_dimensions");
    }
    if !decoder.flush_remaining().map_err(|_| "decode_flush")?.is_empty() {
        return Err("decode_extra_output");
    }
    Ok(())
}

struct Measured {
    encoded: Result<Option<EncodedFrame>>,
    wall: Duration,
    cpu_before: Result<u64>,
    cpu_after: Result<u64>,
    timestamps: Verdict,
}

enum Attempt {
    Output(Sample),
    NoOutput(Traffic),
    Error(Option<Traffic>),
}

/// One measured frame of the original `Encoder::encode`, wrapped in an event capture with a
/// fresh readback cache and fresh process CPU snapshot. Input/output sample timestamps are
/// checked scoped to the attempt and any missing, multiple, unpaired or differing timestamp is
/// fail-closed as an error while retaining the observed traffic. The arm's decoder runs after
/// the capture returns, outside timing, GPU events and metrics.
#[allow(clippy::too_many_arguments)]
fn classify_attempt(
    enc: &mut Encoder,
    base: &Frame,
    force_key: bool,
    decoder: &mut Option<Decoder>,
    out_w: u32,
    out_h: u32,
) -> Attempt {
    let frame = base.uncached();
    let captured: Option<(Measured, Traffic, bool)> = gpu_events::capture(|| {
        let cpu_before = process_cpu_100ns();
        let started = Instant::now();
        let scope = TimestampScope::begin();
        let encoded = enc.encode(&frame, force_key);
        let wall = started.elapsed();
        let audit = scope.finish();
        let cpu_after = process_cpu_100ns();
        let timestamps = match &encoded {
            Ok(Some(_)) => audit.output_verdict(),
            Ok(None) => audit.no_output_verdict(),
            Err(_) => Ok(()),
        };
        Measured {
            encoded,
            wall,
            cpu_before,
            cpu_after,
            timestamps,
        }
    });
    let Some((measured, traffic, resized)) = captured else {
        return Attempt::Error(None);
    };
    let (Ok(cpu_before), Ok(cpu_after)) = (measured.cpu_before, measured.cpu_after) else {
        return Attempt::Error(Some(traffic));
    };
    let Some(cpu_100ns) = cpu_after.checked_sub(cpu_before) else {
        return Attempt::Error(Some(traffic));
    };
    match measured.encoded {
        Ok(Some(output)) => {
            if measured.timestamps.is_err() || !h264_output_has_vcl(&output.data) {
                return Attempt::Error(Some(traffic));
            }
            let Some(decoder) = decoder.as_mut() else {
                return Attempt::Error(Some(traffic));
            };
            if decode_h264_output(decoder, &output.data, out_w, out_h).is_err() {
                return Attempt::Error(Some(traffic));
            }
            let Ok(bytes) = u64::try_from(output.data.len()) else {
                return Attempt::Error(Some(traffic));
            };
            let Ok(latency_us) = u64::try_from(measured.wall.as_micros()) else {
                return Attempt::Error(Some(traffic));
            };
            if bytes == 0 || latency_us == 0 {
                return Attempt::Error(Some(traffic));
            }
            Attempt::Output(Sample {
                latency_us,
                cpu_100ns,
                bytes,
                traffic,
                resized,
            })
        }
        Ok(None) => {
            if measured.timestamps.is_err() {
                return Attempt::Error(Some(traffic));
            }
            Attempt::NoOutput(traffic)
        }
        Err(_) => Attempt::Error(Some(traffic)),
    }
}

fn warmup_frame(
    enc: &mut Encoder,
    frame: &Frame,
    force_key: bool,
    decoder: &mut Decoder,
    out_w: u32,
    out_h: u32,
) -> Verdict {
    let scope = TimestampScope::begin();
    let encoded = enc.encode(frame, force_key);
    let audit = scope.finish();
    match encoded {
        Ok(Some(f)) if h264_output_has_vcl(&f.data) => {
            audit.output_verdict()?;
            decode_h264_output(decoder, &f.data, out_w, out_h)
        }
        Ok(_) => Err("warmup"),
        Err(_) => Err("warmup"),
    }
}

/// One arm's own warmup, entirely excluded from measurement. The arm's decoder is created
/// here and initialized by the first warmup output, then used for every later output.
#[allow(clippy::too_many_arguments)]
fn warmup_arm(
    enc: &mut Encoder,
    source: &D3dSource,
    gpu_frame: &GpuFrame,
    scratch: &mut [u8],
    src_w: u32,
    src_h: u32,
    setup_uploads: &mut u64,
    decoder: &mut Option<Decoder>,
    out_w: u32,
    out_h: u32,
) -> Verdict {
    if decoder.is_none() {
        *decoder = Some(Decoder::new().map_err(|_| "decoder_unavailable")?);
    }
    for i in 0..WARMUP_FRAMES {
        fill_synthetic(scratch, src_w, src_h, WARMUP_BASE + i);
        upload_frame(source, gpu_frame, scratch, src_w).map_err(|_| "upload_sync")?;
        *setup_uploads = setup_uploads.saturating_add(1);
        let base = Frame::from_probe_gpu(gpu_frame.clone(), src_w, src_h);
        let Some(decoder) = decoder.as_mut() else {
            return Err("decoder_unavailable");
        };
        warmup_frame(enc, &base.uncached(), i == 0, decoder, out_w, out_h)?;
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ArmStatus {
    Ok,
    Unsupported,
    Failed,
}

impl ArmStatus {
    fn label(self) -> &'static str {
        match self {
            ArmStatus::Ok => "ok",
            ArmStatus::Unsupported => "unsupported",
            ArmStatus::Failed => "failed",
        }
    }
}

/// Per-arm measured evidence. `slots[i]` is the measured sample for frame index `i`, preserving
/// same-sample mapping between the interleaved arms. `all_traffic` covers every measured attempt
/// (including no-output and error outcomes) when observable; `all_traffic_complete == false`
/// means at least one attempt's traffic was unobserved and totals are reported as unavailable.
struct ArmResult {
    status: ArmStatus,
    reason: &'static str,
    attempts: u64,
    outputs: u64,
    no_output: u64,
    errors: u64,
    slots: Vec<Option<Sample>>,
    all_traffic: Option<TrafficTotals>,
    all_traffic_complete: bool,
}

impl ArmResult {
    fn pending() -> Self {
        Self {
            status: ArmStatus::Ok,
            reason: "",
            attempts: 0,
            outputs: 0,
            no_output: 0,
            errors: 0,
            slots: vec![None; MEASURED_FRAMES],
            all_traffic: Some(TrafficTotals::default()),
            all_traffic_complete: true,
        }
    }

    fn unavailable(status: ArmStatus, reason: &'static str) -> Self {
        Self {
            status,
            reason,
            attempts: 0,
            outputs: 0,
            no_output: 0,
            errors: 0,
            slots: vec![None; MEASURED_FRAMES],
            all_traffic: None,
            all_traffic_complete: false,
        }
    }

    fn observed(&self) -> Vec<Sample> {
        self.slots.iter().filter_map(|sample| *sample).collect()
    }
}

fn add_attempt_traffic(arm: &mut ArmResult, traffic: Option<Traffic>) {
    let Some(traffic) = traffic else {
        arm.all_traffic = None;
        arm.all_traffic_complete = false;
        return;
    };
    if !arm.all_traffic_complete {
        return;
    }
    let complete = match arm.all_traffic.as_mut() {
        Some(totals) => totals.add(traffic).is_some(),
        None => false,
    };
    if !complete {
        arm.all_traffic = None;
        arm.all_traffic_complete = false;
    }
}

#[allow(clippy::too_many_arguments)]
fn record_attempt(
    arm: &mut ArmResult,
    slot: usize,
    enc: &mut Encoder,
    base: &Frame,
    force_key: bool,
    decoder: &mut Option<Decoder>,
    out_w: u32,
    out_h: u32,
) {
    arm.attempts += 1;
    match classify_attempt(enc, base, force_key, decoder, out_w, out_h) {
        Attempt::Output(sample) => {
            arm.outputs += 1;
            add_attempt_traffic(arm, Some(sample.traffic));
            arm.slots[slot] = Some(sample);
        }
        Attempt::NoOutput(traffic) => {
            arm.no_output += 1;
            add_attempt_traffic(arm, Some(traffic));
        }
        Attempt::Error(traffic) => {
            arm.errors += 1;
            add_attempt_traffic(arm, traffic);
        }
    }
}

fn finalize_arm(arm: &mut ArmResult) {
    if arm.status == ArmStatus::Ok
        && (arm.attempts != MEASURED_FRAMES as u64
            || arm.outputs != MEASURED_FRAMES as u64
            || arm.no_output != 0
            || arm.errors != 0
            || arm.slots.iter().any(Option::is_none))
    {
        arm.status = ArmStatus::Failed;
        arm.reason = "measurement";
    }
}

#[allow(clippy::too_many_arguments)]
fn warmup_or_fail(
    arm: &mut ArmResult,
    encoder: &mut Option<Encoder>,
    source: &D3dSource,
    gpu_frame: &GpuFrame,
    scratch: &mut [u8],
    src_w: u32,
    src_h: u32,
    setup_uploads: &mut u64,
    decoder: &mut Option<Decoder>,
    out_w: u32,
    out_h: u32,
) {
    let result = match encoder.as_mut() {
        Some(enc) => warmup_arm(
            enc,
            source,
            gpu_frame,
            scratch,
            src_w,
            src_h,
            setup_uploads,
            decoder,
            out_w,
            out_h,
        ),
        None => return,
    };
    if let Err(reason) = result {
        arm.status = ArmStatus::Failed;
        arm.reason = reason;
        *encoder = None;
        *decoder = None;
    }
}

/// Totals of `gpu_events`-instrumented events only. Synthetic setup uploads happen outside the
/// capture/timing window and are counted separately; these totals never prove zero-copy.
#[derive(Default)]
struct TrafficTotals {
    gpu_copies: u64,
    gpu_bytes: u64,
    raw_readbacks: u64,
    raw_readback_payload_bytes: u64,
    raw_readback_padded_bytes: u64,
    gpu_conversions: u64,
    cpu_conversions: u64,
    app_upload_events: u64,
    app_upload_bytes: u64,
}

impl TrafficTotals {
    fn add(&mut self, traffic: Traffic) -> Option<()> {
        self.gpu_copies = self.gpu_copies.checked_add(traffic.gpu_copies)?;
        self.gpu_bytes = self.gpu_bytes.checked_add(traffic.gpu_bytes)?;
        self.raw_readbacks = self.raw_readbacks.checked_add(traffic.readbacks)?;
        self.raw_readback_payload_bytes = self
            .raw_readback_payload_bytes
            .checked_add(traffic.readback_bytes)?;
        self.raw_readback_padded_bytes = self
            .raw_readback_padded_bytes
            .checked_add(traffic.padded_bytes)?;
        self.gpu_conversions = self.gpu_conversions.checked_add(traffic.gpu_conversions)?;
        self.cpu_conversions = self.cpu_conversions.checked_add(traffic.cpu_conversions)?;
        self.app_upload_events = self.app_upload_events.checked_add(traffic.uploads)?;
        self.app_upload_bytes = self.app_upload_bytes.checked_add(traffic.upload_bytes)?;
        Some(())
    }
}

fn traffic_totals(samples: &[Sample]) -> Option<TrafficTotals> {
    let mut totals = TrafficTotals::default();
    for sample in samples {
        totals.add(sample.traffic)?;
    }
    Some(totals)
}

fn show(value: Option<u64>) -> String {
    match value {
        Some(value) => value.to_string(),
        None => "unavailable".to_string(),
    }
}

#[allow(clippy::too_many_arguments)]
fn print_arm(
    arm: &ArmResult,
    arm_name: &str,
    label: &str,
    src_w: u32,
    src_h: u32,
    out_w: u32,
    out_h: u32,
    adapter_index: usize,
    mft_index: usize,
) {
    let observed = arm.observed();
    let samples = observed.len();
    let summary = if samples == 0 {
        None
    } else {
        gpu_probe::summarize(&observed, samples)
    };
    let totals = if samples == 0 {
        None
    } else {
        traffic_totals(&observed)
    };
    let all_totals = if arm.attempts > 0 && arm.all_traffic_complete {
        arm.all_traffic.as_ref()
    } else {
        None
    };
    let resized = if observed.is_empty() {
        "unavailable".to_string()
    } else {
        let first = observed[0].resized;
        if observed.iter().all(|sample| sample.resized == first) {
            u8::from(first).to_string()
        } else {
            "mixed".to_string()
        }
    };
    let reason = if arm.reason.is_empty() {
        "none"
    } else {
        arm.reason
    };
    let unsupported = u8::from(arm.status == ArmStatus::Unsupported);
    let failed = u8::from(arm.status == ArmStatus::Failed);
    println!(
        "gpu_pair_lab=synthetic-v1 arm={arm_name} combo={label} source={src_w}x{src_h} output={out_w}x{out_h} adapter_index={adapter_index} mft_index={mft_index} status={} reason={reason} unsupported={unsupported} failed={failed} attempts={} outputs={} no_output={} errors={} samples={samples} wall_p95_us={} cpu_p95_100ns={} output_bytes={} instrumented_gpu_copies={} instrumented_gpu_bytes={} instrumented_raw_readbacks={} instrumented_raw_readback_payload_bytes={} instrumented_raw_readback_padded_bytes={} instrumented_gpu_conversions={} instrumented_cpu_conversions={} instrumented_app_upload_events={} instrumented_app_upload_bytes={} all_attempt_instrumented_gpu_copies={} all_attempt_instrumented_gpu_bytes={} all_attempt_instrumented_raw_readbacks={} all_attempt_instrumented_raw_readback_payload_bytes={} all_attempt_instrumented_raw_readback_padded_bytes={} all_attempt_instrumented_gpu_conversions={} all_attempt_instrumented_cpu_conversions={} all_attempt_instrumented_app_upload_events={} all_attempt_instrumented_app_upload_bytes={} resized={resized} app_upload_coverage=unavailable mft_internal_upload=unavailable drops=unavailable idle_activity=unavailable",
        arm.status.label(),
        arm.attempts,
        arm.outputs,
        arm.no_output,
        arm.errors,
        show(summary.map(|summary| summary.latency_p95_us)),
        show(summary.map(|summary| summary.cpu_p95_100ns)),
        show(summary.map(|summary| summary.output_bytes)),
        show(totals.as_ref().map(|totals| totals.gpu_copies)),
        show(totals.as_ref().map(|totals| totals.gpu_bytes)),
        show(totals.as_ref().map(|totals| totals.raw_readbacks)),
        show(totals.as_ref().map(|totals| totals.raw_readback_payload_bytes)),
        show(totals.as_ref().map(|totals| totals.raw_readback_padded_bytes)),
        show(totals.as_ref().map(|totals| totals.gpu_conversions)),
        show(totals.as_ref().map(|totals| totals.cpu_conversions)),
        show(totals.as_ref().map(|totals| totals.app_upload_events)),
        show(totals.as_ref().map(|totals| totals.app_upload_bytes)),
        show(all_totals.map(|totals| totals.gpu_copies)),
        show(all_totals.map(|totals| totals.gpu_bytes)),
        show(all_totals.map(|totals| totals.raw_readbacks)),
        show(all_totals.map(|totals| totals.raw_readback_payload_bytes)),
        show(all_totals.map(|totals| totals.raw_readback_padded_bytes)),
        show(all_totals.map(|totals| totals.gpu_conversions)),
        show(all_totals.map(|totals| totals.cpu_conversions)),
        show(all_totals.map(|totals| totals.app_upload_events)),
        show(all_totals.map(|totals| totals.app_upload_bytes)),
    );
}

struct PairRun {
    gpu: ArmResult,
    memory: ArmResult,
    matched: bool,
    /// Successful synthetic setup uploads (D3D11 update + event-query fence), outside timing.
    synthetic_setup_uploads: u64,
}

#[allow(clippy::too_many_arguments)]
fn print_run(
    label: &str,
    src_w: u32,
    src_h: u32,
    out_w: u32,
    out_h: u32,
    adapter_index: usize,
    mft_index: usize,
    run: &PairRun,
) {
    print_arm(
        &run.gpu,
        "gpu",
        label,
        src_w,
        src_h,
        out_w,
        out_h,
        adapter_index,
        mft_index,
    );
    print_arm(
        &run.memory,
        "forced_memory",
        label,
        src_w,
        src_h,
        out_w,
        out_h,
        adapter_index,
        mft_index,
    );
    let gpu_unsupported = run.gpu.status == ArmStatus::Unsupported;
    let gpu_failed = run.gpu.status == ArmStatus::Failed;
    let memory_unsupported = run.memory.status == ArmStatus::Unsupported;
    let memory_failed = run.memory.status == ArmStatus::Failed;
    let pair_unsupported = u8::from(gpu_unsupported || memory_unsupported);
    let both_ok = run.gpu.status == ArmStatus::Ok && run.memory.status == ArmStatus::Ok;
    let pair_failed =
        u8::from(gpu_failed || memory_failed || (both_ok && !run.matched));
    println!(
        "gpu_pair_lab=synthetic-v1 combo={label} source={src_w}x{src_h} output={out_w}x{out_h} adapter_index={adapter_index} mft_index={mft_index} gpu_unsupported={} gpu_failed={} memory_unsupported={} memory_failed={} pair_matches={} pair_unsupported={pair_unsupported} pair_failed={pair_failed} synthetic_setup_uploads={} synthetic_setup_uploads_scope=outside_timing_update_fence",
        u8::from(gpu_unsupported),
        u8::from(gpu_failed),
        u8::from(memory_unsupported),
        u8::from(memory_failed),
        u8::from(run.matched),
        run.synthetic_setup_uploads,
    );
}

/// Runs both arms for one `(adapter, source, output, matching MFT)` combination. Setup, the
/// encoder smoke test and each arm's own warmup are excluded from measurement. Measurement
/// interleaves the two arms per frame with the first arm alternating by frame and combination
/// ordinal, and uses the same uploaded frame index for both arms (same-sample mapping).
#[allow(clippy::too_many_arguments)]
fn run_pair(
    key: MatchKey,
    source: &D3dSource,
    gpu_frame: &GpuFrame,
    src_w: u32,
    src_h: u32,
    out_w: u32,
    out_h: u32,
    combo_ordinal: usize,
) -> PairRun {
    let mut synthetic_setup_uploads = 0u64;
    if gpu_probe::payload_bytes(Format::Nv12, out_w, out_h).is_none()
        || gpu_probe::payload_bytes(Format::Bgra, src_w, src_h).is_none()
    {
        return PairRun {
            gpu: ArmResult::unavailable(ArmStatus::Unsupported, "invalid_dimensions"),
            memory: ArmResult::unavailable(ArmStatus::Unsupported, "invalid_dimensions"),
            matched: false,
            synthetic_setup_uploads,
        };
    }
    let mut scratch = vec![0u8; src_w as usize * src_h as usize * 4];
    fill_synthetic(&mut scratch, src_w, src_h, WARMUP_BASE);
    if upload_frame(source, gpu_frame, &scratch, src_w).is_err() {
        return PairRun {
            gpu: ArmResult::unavailable(ArmStatus::Failed, "upload_sync"),
            memory: ArmResult::unavailable(ArmStatus::Failed, "upload_sync"),
            matched: false,
            synthetic_setup_uploads,
        };
    }
    synthetic_setup_uploads = synthetic_setup_uploads.saturating_add(1);

    let source_id = gpu_frame.source();
    let (mut gpu_arm, mut gpu_enc) = match open_arm(key, gpu_frame, out_w, out_h, Arm::Gpu) {
        Ok(encoder) => (
            ArmResult::pending(),
            Some(wrap_encoder(encoder, true, src_w, src_h, source_id)),
        ),
        Err(failure) => (
            ArmResult::unavailable(failure.status(), failure.reason()),
            None,
        ),
    };
    let (mut mem_arm, mut mem_enc) =
        match open_arm(key, gpu_frame, out_w, out_h, Arm::ForcedMemory) {
            Ok(encoder) => (
                ArmResult::pending(),
                Some(wrap_encoder(encoder, false, src_w, src_h, source_id)),
            ),
            Err(failure) => (
                ArmResult::unavailable(failure.status(), failure.reason()),
                None,
            ),
        };

    // Independent per-arm decoder state: created from each arm's own first warmup output and
    // never shared between arms or combinations.
    let mut gpu_decoder: Option<Decoder> = None;
    let mut mem_decoder: Option<Decoder> = None;

    // Separate per-arm warmup, excluded from measurement; order alternates across combinations.
    if combo_ordinal % 2 == 0 {
        warmup_or_fail(
            &mut gpu_arm,
            &mut gpu_enc,
            source,
            gpu_frame,
            &mut scratch,
            src_w,
            src_h,
            &mut synthetic_setup_uploads,
            &mut gpu_decoder,
            out_w,
            out_h,
        );
        warmup_or_fail(
            &mut mem_arm,
            &mut mem_enc,
            source,
            gpu_frame,
            &mut scratch,
            src_w,
            src_h,
            &mut synthetic_setup_uploads,
            &mut mem_decoder,
            out_w,
            out_h,
        );
    } else {
        warmup_or_fail(
            &mut mem_arm,
            &mut mem_enc,
            source,
            gpu_frame,
            &mut scratch,
            src_w,
            src_h,
            &mut synthetic_setup_uploads,
            &mut mem_decoder,
            out_w,
            out_h,
        );
        warmup_or_fail(
            &mut gpu_arm,
            &mut gpu_enc,
            source,
            gpu_frame,
            &mut scratch,
            src_w,
            src_h,
            &mut synthetic_setup_uploads,
            &mut gpu_decoder,
            out_w,
            out_h,
        );
    }

    if gpu_enc.is_some() || mem_enc.is_some() {
        for i in 0..MEASURED_FRAMES {
            // Fresh upload outside timing; both arms measure the same frame index.
            fill_synthetic(&mut scratch, src_w, src_h, i as u32);
            if upload_frame(source, gpu_frame, &scratch, src_w).is_err() {
                for arm in [&mut gpu_arm, &mut mem_arm] {
                    if arm.status == ArmStatus::Ok {
                        arm.status = ArmStatus::Failed;
                        arm.reason = "upload_sync";
                    }
                }
                break;
            }
            synthetic_setup_uploads = synthetic_setup_uploads.saturating_add(1);
            let base = Frame::from_probe_gpu(gpu_frame.clone(), src_w, src_h);
            let force_key = i == 0;
            let gpu_first = (i + combo_ordinal) % 2 == 0;
            match (gpu_enc.as_mut(), mem_enc.as_mut()) {
                (Some(gpu), Some(memory)) => {
                    if gpu_first {
                        record_attempt(
                            &mut gpu_arm,
                            i,
                            gpu,
                            &base,
                            force_key,
                            &mut gpu_decoder,
                            out_w,
                            out_h,
                        );
                        record_attempt(
                            &mut mem_arm,
                            i,
                            memory,
                            &base,
                            force_key,
                            &mut mem_decoder,
                            out_w,
                            out_h,
                        );
                    } else {
                        record_attempt(
                            &mut mem_arm,
                            i,
                            memory,
                            &base,
                            force_key,
                            &mut mem_decoder,
                            out_w,
                            out_h,
                        );
                        record_attempt(
                            &mut gpu_arm,
                            i,
                            gpu,
                            &base,
                            force_key,
                            &mut gpu_decoder,
                            out_w,
                            out_h,
                        );
                    }
                }
                (Some(gpu), None) => record_attempt(
                    &mut gpu_arm,
                    i,
                    gpu,
                    &base,
                    force_key,
                    &mut gpu_decoder,
                    out_w,
                    out_h,
                ),
                (None, Some(memory)) => record_attempt(
                    &mut mem_arm,
                    i,
                    memory,
                    &base,
                    force_key,
                    &mut mem_decoder,
                    out_w,
                    out_h,
                ),
                (None, None) => {}
            }
        }
    }
    finalize_arm(&mut gpu_arm);
    finalize_arm(&mut mem_arm);

    let mut matched = false;
    if gpu_arm.status == ArmStatus::Ok && mem_arm.status == ArmStatus::Ok {
        let gpu_samples: Option<Vec<Sample>> = gpu_arm.slots.iter().copied().collect();
        let mem_samples: Option<Vec<Sample>> = mem_arm.slots.iter().copied().collect();
        if let (Some(gpu_samples), Some(mem_samples)) = (gpu_samples, mem_samples) {
            let trial = Trial {
                source: (src_w, src_h),
                output: (out_w, out_h),
                adapter: Some(key.luid),
                mft: Some(key.clsid),
            };
            matched = gpu_probe::pair_matches(
                &gpu_samples,
                &mem_samples,
                MEASURED_FRAMES,
                trial,
                trial,
            );
        }
    }
    PairRun {
        gpu: gpu_arm,
        memory: mem_arm,
        matched,
        synthetic_setup_uploads,
    }
}

#[test]
fn h264_output_requires_vcl_nal_beyond_parameter_sets() {
    // Annex-B SPS (type 7) + PPS (type 8) only: header-only, no VCL NAL.
    let headers: &[u8] = &[
        0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1e, 0x95, 0xa8, 0x14, 0x01, 0, 0, 1, 0x68, 0xce, 0x3c,
        0x80,
    ];
    assert!(!h264_output_has_vcl(&[]));
    assert!(!h264_output_has_vcl(headers));
    // SEI (6) and AUD (9) are non-VCL as well.
    let mut non_vcl = headers.to_vec();
    non_vcl.extend_from_slice(&[0, 0, 1, 0x06, 0x05, 0x01, 0x80]);
    non_vcl.extend_from_slice(&[0, 0, 1, 0x09, 0x10]);
    assert!(!h264_output_has_vcl(&non_vcl));
    // A complete-looking type 1 or 5 VCL NAL counts as video.
    for nal in [0x65u8, 0x41, 0x61, 0x01] {
        let mut video = headers.to_vec();
        video.extend_from_slice(&[0, 0, 1, nal, 0x88, 0x84, 0x21]);
        assert!(h264_output_has_vcl(&video), "NAL header {nal:#04x}");
    }
    // Partitioned VCL types (2..=4) are rejected conservatively.
    for nal in [0x02u8, 0x03, 0x04, 0x62, 0x63, 0x64] {
        let mut video = headers.to_vec();
        video.extend_from_slice(&[0, 0, 1, nal, 0x88, 0x84, 0x21]);
        assert!(!h264_output_has_vcl(&video), "partition NAL header {nal:#04x}");
    }
    // SPS bytes without an Annex-B start code are not a NAL unit.
    assert!(!h264_output_has_vcl(&[0x67, 0x42, 0x00, 0x1e]));
}

/// Paired H.264 Media Foundation measurement on every hardware adapter. Ignored: runs alone in
/// its own process with `RETE_GPU_PAIR_LAB=synthetic-v1`, allocates owned synthetic GPU textures,
/// never acquires the desktop, and requires every listed resolution combination to be confirmed.
#[test]
#[ignore]
fn paired_h264_mf_gpu_vs_forced_memory() {
    assert!(
        std::env::var(ENV_NAME).ok().as_deref() == Some(ENV_VALUE),
        "set RETE_GPU_PAIR_LAB=synthetic-v1 to run the single synthetic GPU pair lab test"
    );
    let adapters = match strict_hardware_adapters() {
        Ok(adapters) if !adapters.is_empty() => adapters,
        Ok(_) => {
            panic!("no hardware adapter available for paired H.264 Media Foundation measurement")
        }
        Err(reason) => panic!("hardware adapter enumeration failed: {reason}"),
    };
    println!(
        "gpu_pair_lab=synthetic-v1 env={ENV_NAME}={ENV_VALUE} tests_executed=unavailable warmup_frames_per_arm={WARMUP_FRAMES} measured_attempts_per_arm={MEASURED_FRAMES} setup=excluded counters=reset_per_attempt synthetic_setup_uploads_scope=outside_timing_update_fence app_upload_coverage=unavailable mft_internal_upload=unavailable drops=unavailable idle_activity=unavailable"
    );
    // Per-adapter coverage: success is never pooled across adapters.
    let mut confirmed = vec![[false; COMBOS.len()]; adapters.len()];

    for (adapter_index, adapter) in adapters.iter().enumerate() {
        let setup = (|| -> std::result::Result<(Arc<D3dSource>, Vec<MatchKey>), &'static str> {
            let (device, ctx) = match create_device(adapter) {
                Ok((device, ctx, true)) => (device, ctx),
                Ok(_) => return Err("video_unavailable"),
                Err(_) => return Err("device_unavailable"),
            };
            let d3d = D3dSource::new(device, ctx).map_err(|_| "device_unavailable")?;
            let d3d = Arc::new(d3d);
            let luid = d3d.luid();
            let Ok(activates) = enum_mfts(Codec::H264, Some(luid)) else {
                return Err("mft_enum_unavailable");
            };
            let mut keys: Vec<MatchKey> = Vec::new();
            for activate in &activates {
                if let Some(key) = activation_key(activate, luid)
                    && !keys.contains(&key)
                {
                    keys.push(key);
                }
            }
            drop(activates);
            if keys.is_empty() {
                return Err("no_matching_mft");
            }
            Ok((d3d, keys))
        })();
        let (d3d, keys) = match setup {
            Ok(setup) => setup,
            Err(reason) => {
                println!(
                    "gpu_pair_lab=synthetic-v1 adapter_index={adapter_index} adapter_setup=unsupported reason={reason}"
                );
                for &(label, (src_w, src_h), (out_w, out_h)) in COMBOS.iter() {
                    let run = PairRun {
                        gpu: ArmResult::unavailable(ArmStatus::Unsupported, reason),
                        memory: ArmResult::unavailable(ArmStatus::Unsupported, reason),
                        matched: false,
                        synthetic_setup_uploads: 0,
                    };
                    print_run(
                        label,
                        src_w,
                        src_h,
                        out_w,
                        out_h,
                        adapter_index,
                        0,
                        &run,
                    );
                }
                continue;
            }
        };

        for (combo_index, &(label, (src_w, src_h), (out_w, out_h))) in
            COMBOS.iter().enumerate()
        {
            let Ok(gpu_frame) = GpuFrame::new(d3d.clone(), src_w, src_h, Rotation::None) else {
                println!(
                    "gpu_pair_lab=synthetic-v1 combo={label} source={src_w}x{src_h} output={out_w}x{out_h} adapter_index={adapter_index} combo_setup=unsupported reason=source_texture_unavailable"
                );
                let run = PairRun {
                    gpu: ArmResult::unavailable(
                        ArmStatus::Unsupported,
                        "source_texture_unavailable",
                    ),
                    memory: ArmResult::unavailable(
                        ArmStatus::Unsupported,
                        "source_texture_unavailable",
                    ),
                    matched: false,
                    synthetic_setup_uploads: 0,
                };
                print_run(
                    label,
                    src_w,
                    src_h,
                    out_w,
                    out_h,
                    adapter_index,
                    0,
                    &run,
                );
                continue;
            };
            for (mft_index, &key) in keys.iter().enumerate() {
                let run = run_pair(
                    key,
                    &d3d,
                    &gpu_frame,
                    src_w,
                    src_h,
                    out_w,
                    out_h,
                    adapter_index * COMBOS.len() + combo_index,
                );
                print_run(
                    label,
                    src_w,
                    src_h,
                    out_w,
                    out_h,
                    adapter_index,
                    mft_index,
                    &run,
                );
                if run.matched {
                    confirmed[adapter_index][combo_index] = true;
                    break;
                }
            }
        }
    }

    let mut confirmed_count = 0usize;
    let mut missing: Vec<String> = Vec::new();
    for (adapter_index, flags) in confirmed.iter().enumerate() {
        for (combo_index, &done) in flags.iter().enumerate() {
            if done {
                confirmed_count += 1;
            } else {
                missing.push(format!("{adapter_index}:{}", COMBOS[combo_index].0));
            }
        }
    }
    let required = adapters.len() * COMBOS.len();
    println!(
        "gpu_pair_lab=synthetic-v1 summary confirmed_combinations={confirmed_count} required_combinations={required} adapters={} combos_per_adapter={}",
        adapters.len(),
        COMBOS.len()
    );
    assert!(
        missing.is_empty(),
        "paired H.264 measurement incomplete: missing required combinations (see gpu_pair_lab lines for explicit unsupported/failed flags): {}",
        missing.join(",")
    );
}
