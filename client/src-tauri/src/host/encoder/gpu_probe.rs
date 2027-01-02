//! Pure #179 GPU readback measurement evidence. Harness supplies timings; this module records traffic.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format { Bgra, Fp16, Nv12 }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Path { Gpu, ForcedMemory }

pub fn payload_bytes(format: Format, width: u32, height: u32) -> Option<u64> {
    if width == 0 || height == 0 { return None; }
    let area = u64::from(width).checked_mul(u64::from(height))?;
    match format {
        Format::Bgra => area.checked_mul(4),
        Format::Fp16 => area.checked_mul(8),
        Format::Nv12 if width % 2 == 0 && height % 2 == 0 => area.checked_add(area / 2),
        Format::Nv12 => None,
    }
}

#[derive(Default, Copy, Clone, Eq, PartialEq, Debug)]
pub struct Traffic {
    pub gpu_copies: u64, pub gpu_bytes: u64, pub readbacks: u64, pub readback_bytes: u64,
    pub padded_bytes: u64, pub uploads: u64, pub upload_bytes: u64, pub conversions: u64,
    pub converted_bytes: u64, pub gpu_conversions: u64, pub cpu_conversions: u64,
    pub readback_size: Option<(u32, u32)>, pub conversion_size: Option<(u32, u32)>,
}

impl Traffic {
    pub fn copy_gpu(&mut self, format: Format, width: u32, height: u32) -> Option<()> {
        let bytes = payload_bytes(format, width, height)?;
        *self = Traffic {
            gpu_copies: self.gpu_copies.checked_add(1)?,
            gpu_bytes: self.gpu_bytes.checked_add(bytes)?,
            ..*self
        };
        Some(())
    }

    pub fn readback(&mut self, format: Format, width: u32, height: u32, row_pitch: u32) -> Option<()> {
        let payload = payload_bytes(format, width, height)?;
        let min_pitch = match format { Format::Bgra => 4 * u64::from(width), Format::Fp16 => 8 * u64::from(width), Format::Nv12 => u64::from(width) };
        let rows = match format { Format::Nv12 => u64::from(height) + u64::from(height) / 2, Format::Bgra | Format::Fp16 => u64::from(height) };
        let pitch = u64::from(row_pitch);
        if pitch < min_pitch { return None; }
        let mapped = pitch.checked_mul(rows)?;
        *self = Traffic {
            readbacks: self.readbacks.checked_add(1)?,
            readback_bytes: self.readback_bytes.checked_add(payload)?,
            padded_bytes: self.padded_bytes.checked_add(mapped)?,
            readback_size: Some((width, height)),
            ..*self
        };
        Some(())
    }

    pub fn upload(&mut self, format: Format, width: u32, height: u32) -> Option<()> {
        let bytes = payload_bytes(format, width, height)?;
        *self = Traffic {
            uploads: self.uploads.checked_add(1)?,
            upload_bytes: self.upload_bytes.checked_add(bytes)?,
            ..*self
        };
        Some(())
    }

    pub fn convert(&mut self, format: Format, width: u32, height: u32) -> Option<()> {
        let bytes = payload_bytes(format, width, height)?;
        *self = Traffic {
            conversions: self.conversions.checked_add(1)?,
            converted_bytes: self.converted_bytes.checked_add(bytes)?,
            conversion_size: Some((width, height)),
            ..*self
        };
        Some(())
    }

    fn convert_on_path(&mut self, format: Format, width: u32, height: u32, gpu: bool) -> Option<()> {
        let bytes = payload_bytes(format, width, height)?;
        *self = Traffic {
            conversions: self.conversions.checked_add(1)?,
            converted_bytes: self.converted_bytes.checked_add(bytes)?,
            gpu_conversions: if gpu { self.gpu_conversions.checked_add(1)? } else { self.gpu_conversions },
            cpu_conversions: if gpu { self.cpu_conversions } else { self.cpu_conversions.checked_add(1)? },
            conversion_size: Some((width, height)),
            ..*self
        };
        Some(())
    }

    pub fn convert_gpu(&mut self, format: Format, width: u32, height: u32) -> Option<()> {
        self.convert_on_path(format, width, height, true)
    }

    pub fn convert_cpu(&mut self, format: Format, width: u32, height: u32) -> Option<()> {
        self.convert_on_path(format, width, height, false)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sample {
    pub latency_us: u64, pub cpu_100ns: u64, pub bytes: u64, pub traffic: Traffic, pub resized: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub struct Trial {
    pub source: (u32, u32),
    pub output: (u32, u32),
    pub adapter: Option<u64>,
    pub mft: Option<u128>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Summary {
    pub latency_p95_us: u64, pub cpu_p95_100ns: u64, pub output_bytes: u64,
}

fn p95(values: &mut [u64]) -> Option<u64> {
    let n = values.len();
    if n == 0 { return None; }
    let rank = n.checked_mul(95)?.checked_add(99)? / 100;
    values.sort_unstable();
    values.get(rank.checked_sub(1)?).copied()
}

pub fn summarize(samples: &[Sample], expected: usize) -> Option<Summary> {
    if expected == 0 || samples.len() != expected { return None; }
    let (mut latency, mut cpu, mut output_bytes) = (Vec::with_capacity(expected), Vec::with_capacity(expected), 0u64);
    for sample in samples {
        if sample.latency_us == 0 || sample.bytes == 0 { return None; }
        output_bytes = output_bytes.checked_add(sample.bytes)?;
        latency.push(sample.latency_us);
        cpu.push(sample.cpu_100ns);
    }
    Some(Summary { latency_p95_us: p95(&mut latency)?, cpu_p95_100ns: p95(&mut cpu)?, output_bytes })
}

fn path_matches(path: Path, traffic: &Traffic) -> bool {
    match path {
        Path::Gpu => traffic.gpu_conversions == 1 && traffic.cpu_conversions == 0,
        Path::ForcedMemory => traffic.cpu_conversions == 1 && traffic.gpu_conversions == 0,
    }
}

fn valid_dimensions((width, height): (u32, u32)) -> bool {
    width > 0 && height > 0 && width % 2 == 0 && height % 2 == 0
}

fn trial_matches(gpu_trial: Trial, memory_trial: Trial) -> bool {
    valid_dimensions(gpu_trial.source)
        && valid_dimensions(gpu_trial.output)
        && gpu_trial.source == memory_trial.source
        && gpu_trial.output == memory_trial.output
        && gpu_trial.adapter.is_some()
        && gpu_trial.adapter == memory_trial.adapter
        && gpu_trial.mft.is_some()
        && gpu_trial.mft == memory_trial.mft
}

fn gpu_sample_matches(sample: &Sample, output: (u32, u32)) -> bool {
    let Some(converted) = payload_bytes(Format::Nv12, output.0, output.1) else {
        return false;
    };
    let traffic = sample.traffic;
    // Any observed app upload event disqualifies the GPU path. Absence of an app
    // upload event does not prove no internal GPU uploads occurred.
    path_matches(Path::Gpu, &traffic)
        && traffic.readbacks == 0
        && traffic.readback_bytes == 0
        && traffic.padded_bytes == 0
        && traffic.uploads == 0
        && traffic.upload_bytes == 0
        && traffic.conversions == 1
        && traffic.converted_bytes == converted
        && traffic.conversion_size == Some(output)
        && !sample.resized
}

fn memory_sample_matches(sample: &Sample, source: (u32, u32), output: (u32, u32)) -> bool {
    let Some(source_bytes) = payload_bytes(Format::Bgra, source.0, source.1) else {
        return false;
    };
    let Some(converted) = payload_bytes(Format::Nv12, output.0, output.1) else {
        return false;
    };
    let traffic = sample.traffic;
    let rows = u64::from(source.1);
    let min_pitch = 4 * u64::from(source.0);
    let mapped_ok = rows > 0
        && traffic.padded_bytes % rows == 0
        && {
            let pitch = traffic.padded_bytes / rows;
            pitch >= min_pitch && pitch <= u64::from(u32::MAX)
        };
    path_matches(Path::ForcedMemory, &traffic)
        && traffic.readbacks == 1
        && traffic.readback_bytes == source_bytes
        && traffic.readback_size == Some(source)
        && mapped_ok
        && traffic.conversions == 1
        && traffic.converted_bytes == converted
        && traffic.conversion_size == Some(output)
        && sample.resized == (source != output)
}

pub fn pair_matches(
    gpu: &[Sample],
    memory: &[Sample],
    expected: usize,
    gpu_trial: Trial,
    memory_trial: Trial,
) -> bool {
    if !trial_matches(gpu_trial, memory_trial) {
        return false;
    }
    if summarize(gpu, expected).is_none() || summarize(memory, expected).is_none() {
        return false;
    }
    let source = gpu_trial.source;
    let output = gpu_trial.output;
    gpu.iter().all(|sample| gpu_sample_matches(sample, output))
        && memory.iter().all(|sample| memory_sample_matches(sample, source, output))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SOURCE: (u32, u32) = (64, 64);
    const OUTPUT: (u32, u32) = (64, 64);
    const SCALED: (u32, u32) = (32, 32);
    const ADAPTER: u64 = 7;
    const MFT: u128 = 11;

    fn sample(traffic: Traffic, resized: bool) -> Sample {
        Sample { latency_us: 10, cpu_100ns: 0, bytes: 1024, traffic, resized }
    }

    fn repeated(n: usize, sample: Sample) -> Vec<Sample> {
        vec![sample; n]
    }

    fn trial(source: (u32, u32), output: (u32, u32)) -> Trial {
        Trial { source, output, adapter: Some(ADAPTER), mft: Some(MFT) }
    }

    fn gpu_traffic(output: (u32, u32)) -> Traffic {
        let mut traffic = Traffic::default();
        assert_eq!(traffic.convert_gpu(Format::Nv12, output.0, output.1), Some(()));
        traffic
    }

    fn memory_traffic(source: (u32, u32), output: (u32, u32), row_pitch: u32) -> Traffic {
        let mut traffic = Traffic::default();
        assert_eq!(traffic.readback(Format::Bgra, source.0, source.1, row_pitch), Some(()));
        assert_eq!(traffic.convert_cpu(Format::Nv12, output.0, output.1), Some(()));
        traffic
    }

    #[test]
    fn payloads_and_pitch_cover_1080p_4k_nv12_and_odd_dims() {
        assert_eq!(payload_bytes(Format::Bgra, 1920, 1080), Some(8_294_400));
        assert_eq!(payload_bytes(Format::Fp16, 1920, 1080), Some(16_588_800));
        assert_eq!(payload_bytes(Format::Nv12, 1920, 1080), Some(3_110_400));
        assert_eq!(payload_bytes(Format::Bgra, 3840, 2160), Some(33_177_600));
        assert_eq!(payload_bytes(Format::Fp16, 3840, 2160), Some(66_355_200));
        assert_eq!(payload_bytes(Format::Nv12, 3840, 2160), Some(12_441_600));
        assert_eq!(payload_bytes(Format::Bgra, 3, 5), Some(60));
        assert_eq!(payload_bytes(Format::Fp16, 3, 5), Some(120));
        assert_eq!(payload_bytes(Format::Nv12, 4, 2), Some(12));
        for (f, w, h) in [(Format::Nv12, 3, 4), (Format::Nv12, 4, 3), (Format::Bgra, 0, 4), (Format::Fp16, 4, 0)] {
            assert_eq!(payload_bytes(f, w, h), None);
        }
        let mut t = Traffic::default();
        assert_eq!(t.readback(Format::Bgra, 1920, 1080, 7680), Some(()));
        assert_eq!((t.readbacks, t.readback_bytes, t.padded_bytes), (1, 8_294_400, 8_294_400));
        let mut t = Traffic::default();
        assert_eq!(t.readback(Format::Bgra, 1920, 1080, 8000), Some(()));
        assert_eq!((t.readbacks, t.readback_bytes, t.padded_bytes), (1, 8_294_400, 8_640_000));
        let mut t = Traffic::default();
        assert_eq!(t.readback(Format::Fp16, 3840, 2160, 32_768), Some(()));
        assert_eq!((t.readbacks, t.readback_bytes, t.padded_bytes), (1, 66_355_200, 70_778_880));
        let mut t = Traffic::default();
        assert_eq!(t.readback(Format::Nv12, 1920, 1080, 2048), Some(()));
        assert_eq!((t.readbacks, t.readback_bytes, t.padded_bytes), (1, 3_110_400, 3_317_760));
        let mut t = Traffic::default();
        for (f, w, h, pitch) in [
            (Format::Bgra, 1920, 1080, 7679), (Format::Fp16, 1920, 1080, 15_359), (Format::Nv12, 1920, 1080, 1919),
            (Format::Nv12, 1919, 1080, 4096), (Format::Nv12, 1920, 1079, 4096),
        ] {
            assert_eq!(t.readback(f, w, h, pitch), None);
        }
        assert_eq!(t, Traffic::default());
    }

    #[test]
    fn events_count_only_observed_roi_regions_and_separate_conversion_volume() {
        let empty = Traffic::default();
        assert_eq!((empty.gpu_copies, empty.gpu_bytes, empty.uploads, empty.upload_bytes, empty.conversions, empty.converted_bytes, empty.readbacks, empty.readback_bytes, empty.padded_bytes), (0, 0, 0, 0, 0, 0, 0, 0, 0));
        let mut t = Traffic::default();
        assert_eq!(t.copy_gpu(Format::Bgra, 320, 180), Some(()));
        assert_eq!(t.convert(Format::Bgra, 320, 180), Some(()));
        assert_eq!(t.upload(Format::Bgra, 320, 180), Some(()));
        assert_eq!(t.readback(Format::Bgra, 320, 180, 1408), Some(()));
        assert_eq!((t.gpu_copies, t.gpu_bytes), (1, 230_400));
        assert_eq!((t.conversions, t.converted_bytes), (1, 230_400));
        assert_eq!((t.uploads, t.upload_bytes), (1, 230_400));
        assert_eq!((t.readbacks, t.readback_bytes), (1, 230_400));
        assert_eq!(t.padded_bytes, 253_440);
        assert_ne!(t.gpu_bytes, 8_294_400);
    }

    #[test]
    fn overflow_and_invalid_updates_leave_traffic_unchanged() {
        let base = Traffic {
            gpu_copies: 7, gpu_bytes: 700, readbacks: 3, readback_bytes: 300, padded_bytes: 400,
            uploads: 2, upload_bytes: 200, conversions: 1, converted_bytes: 100,
            gpu_conversions: 1, cpu_conversions: 1, readback_size: None, conversion_size: None,
        };
        let mut t = base;
        assert_eq!(t.copy_gpu(Format::Bgra, u32::MAX, u32::MAX), None);
        assert_eq!(t, base);
        assert_eq!(t.upload(Format::Nv12, 3, 4), None);
        assert_eq!(t, base);
        assert_eq!(t.convert(Format::Fp16, 0, 4), None);
        assert_eq!(t, base);
        assert_eq!(t.readback(Format::Nv12, 4, 4_294_967_294, u32::MAX), None);
        assert_eq!(t, base);
        assert_eq!(t.readback(Format::Bgra, 1_073_741_824, 1, u32::MAX), None);
        assert_eq!(t, base);
        let cases: [(Traffic, fn(&mut Traffic) -> Option<()>); 8] = [
            (Traffic { gpu_bytes: u64::MAX - 10, ..Traffic::default() }, |t| t.copy_gpu(Format::Bgra, 16, 16)),
            (Traffic { gpu_copies: u64::MAX, ..Traffic::default() }, |t| t.copy_gpu(Format::Bgra, 16, 16)),
            (Traffic { upload_bytes: u64::MAX, ..Traffic::default() }, |t| t.upload(Format::Bgra, 2, 2)),
            (Traffic { converted_bytes: u64::MAX, ..Traffic::default() }, |t| t.convert(Format::Bgra, 2, 2)),
            (Traffic { gpu_conversions: u64::MAX, ..Traffic::default() }, |t| t.convert_gpu(Format::Bgra, 2, 2)),
            (Traffic { cpu_conversions: u64::MAX, ..Traffic::default() }, |t| t.convert_cpu(Format::Bgra, 2, 2)),
            (Traffic { readbacks: 5, readback_bytes: u64::MAX - 10, ..Traffic::default() }, |t| t.readback(Format::Bgra, 16, 16, 64)),
            (Traffic { readbacks: 5, padded_bytes: u64::MAX - 10, ..Traffic::default() }, |t| t.readback(Format::Bgra, 16, 16, 64)),
        ];
        for (before, op) in cases {
            let mut t = before;
            assert_eq!(op(&mut t), None);
            assert_eq!(t, before);
        }
    }

    #[test]
    fn summarize_uses_nearest_rank_and_allows_zero_cpu() {
        let samples: Vec<Sample> = (1..=20u64)
            .map(|i| Sample { latency_us: i * 10, cpu_100ns: 1_000 - i * 10, bytes: 1_000, traffic: Traffic::default(), resized: false })
            .collect();
        assert_eq!(summarize(&samples, 20), Some(Summary { latency_p95_us: 190, cpu_p95_100ns: 980, output_bytes: 20_000 }));
        let single = [Sample { latency_us: 42, cpu_100ns: 0, bytes: 7, traffic: Traffic::default(), resized: false }];
        assert_eq!(summarize(&single, 1), Some(Summary { latency_p95_us: 42, cpu_p95_100ns: 0, output_bytes: 7 }));
        let five: Vec<Sample> = [5u64, 1, 4, 2, 3].into_iter()
            .map(|latency_us| Sample { latency_us, cpu_100ns: 0, bytes: 10, traffic: Traffic::default(), resized: false })
            .collect();
        assert_eq!(summarize(&five, 5).map(|s| s.latency_p95_us), Some(5));
    }

    #[test]
    fn summarize_rejects_zero_insufficient_partial_and_overflow() {
        let ok = Sample { latency_us: 10, cpu_100ns: 0, bytes: 100, traffic: Traffic::default(), resized: false };
        assert_eq!(summarize(&[], 0), None);
        assert_eq!(summarize(&[], 1), None);
        assert_eq!(summarize(&[ok], 0), None);
        assert_eq!(summarize(&[ok], 2), None);
        assert_eq!(summarize(&[ok, ok], 1), None);
        assert_eq!(summarize(&[Sample { latency_us: 0, ..ok }], 1), None);
        assert_eq!(summarize(&[Sample { bytes: 0, ..ok }], 1), None);
        assert_eq!(summarize(&[Sample { bytes: u64::MAX, ..ok }, ok], 2), None);
    }

    #[test]
    fn pair_matches_accepts_complete_gpu_and_forced_memory_evidence() {
        let same = trial(SOURCE, OUTPUT);
        let gpu = repeated(3, sample(gpu_traffic(OUTPUT), false));
        let tight = repeated(3, sample(memory_traffic(SOURCE, OUTPUT, 256), false));
        let padded = repeated(3, sample(memory_traffic(SOURCE, OUTPUT, 320), false));
        assert!(pair_matches(&gpu, &tight, 3, same, same));
        assert!(pair_matches(&gpu, &padded, 3, same, same));

        let scaled = trial(SOURCE, SCALED);
        let gpu_scaled = repeated(3, sample(gpu_traffic(SCALED), false));
        let resized_tight = repeated(3, sample(memory_traffic(SOURCE, SCALED, 256), true));
        let resized_padded = repeated(3, sample(memory_traffic(SOURCE, SCALED, 512), true));
        assert!(pair_matches(&gpu_scaled, &resized_tight, 3, scaled, scaled));
        assert!(pair_matches(&gpu_scaled, &resized_padded, 3, scaled, scaled));

        // Pairing validates evidence only; it never ranks latency in either direction.
        let mut gpu_slow = gpu.clone();
        gpu_slow.iter_mut().for_each(|sample| sample.latency_us = 10_000);
        assert!(pair_matches(&gpu_slow, &tight, 3, same, same));
        let mut gpu_fast = gpu.clone();
        gpu_fast.iter_mut().for_each(|sample| sample.latency_us = 1);
        let mut memory_slow = tight.clone();
        memory_slow.iter_mut().for_each(|sample| sample.latency_us = 10_000);
        assert!(pair_matches(&gpu_fast, &memory_slow, 3, same, same));
    }

    #[test]
    fn pair_matches_rejects_zero_instrument_and_missing_readback() {
        let same = trial(SOURCE, OUTPUT);
        let gpu = repeated(3, sample(gpu_traffic(OUTPUT), false));
        let memory = repeated(3, sample(memory_traffic(SOURCE, OUTPUT, 256), false));

        let zero_gpu = repeated(3, sample(Traffic::default(), false));
        let one_readback_zero_bytes = repeated(3, sample(Traffic { readbacks: 1, ..Traffic::default() }, false));
        assert!(!pair_matches(&zero_gpu, &one_readback_zero_bytes, 3, same, same));
        assert!(!pair_matches(&zero_gpu, &memory, 3, same, same));
        assert!(!pair_matches(&gpu, &one_readback_zero_bytes, 3, same, same));
        assert!(!pair_matches(&gpu, &zero_gpu, 3, same, same));
        assert!(!pair_matches(&zero_gpu, &zero_gpu, 3, same, same));

        let mut only_readback = Traffic::default();
        assert_eq!(only_readback.readback(Format::Bgra, SOURCE.0, SOURCE.1, 256), Some(()));
        let missing_conversion = repeated(3, sample(only_readback, false));
        assert!(!pair_matches(&gpu, &missing_conversion, 3, same, same));
        assert!(!pair_matches(&missing_conversion, &memory, 3, same, same));

        let only_conversion = repeated(3, sample(gpu_traffic(OUTPUT), false));
        assert!(!pair_matches(&gpu, &only_conversion, 3, same, same));
    }

    #[test]
    fn pair_matches_requires_known_matching_ids_and_even_nonzero_dimensions() {
        let same = trial(SOURCE, OUTPUT);
        let gpu = repeated(3, sample(gpu_traffic(OUTPUT), false));
        let memory = repeated(3, sample(memory_traffic(SOURCE, OUTPUT, 256), false));
        assert!(pair_matches(&gpu, &memory, 3, same, same));

        let mut adapterless = same;
        adapterless.adapter = None;
        assert!(!pair_matches(&gpu, &memory, 3, adapterless, adapterless));
        assert!(!pair_matches(&gpu, &memory, 3, adapterless, same));
        assert!(!pair_matches(&gpu, &memory, 3, same, adapterless));

        let mut mftless = same;
        mftless.mft = None;
        assert!(!pair_matches(&gpu, &memory, 3, mftless, mftless));
        assert!(!pair_matches(&gpu, &memory, 3, mftless, same));
        assert!(!pair_matches(&gpu, &memory, 3, same, mftless));

        let other_adapter = Trial { adapter: Some(ADAPTER + 1), ..same };
        assert!(!pair_matches(&gpu, &memory, 3, same, other_adapter));
        assert!(!pair_matches(&gpu, &memory, 3, other_adapter, same));

        let other_mft = Trial { mft: Some(MFT + 1), ..same };
        assert!(!pair_matches(&gpu, &memory, 3, same, other_mft));
        assert!(!pair_matches(&gpu, &memory, 3, other_mft, same));

        let other_source = trial((32, 64), OUTPUT);
        assert!(!pair_matches(&gpu, &memory, 3, same, other_source));
        assert!(!pair_matches(&gpu, &memory, 3, other_source, same));

        let other_output = trial(SOURCE, SCALED);
        assert!(!pair_matches(&gpu, &memory, 3, same, other_output));
        assert!(!pair_matches(&gpu, &memory, 3, other_output, same));

        for (source, output) in [
            ((0, 64), OUTPUT),
            ((64, 0), OUTPUT),
            ((63, 64), OUTPUT),
            ((64, 63), OUTPUT),
            (SOURCE, (0, 64)),
            (SOURCE, (64, 0)),
            (SOURCE, (63, 64)),
            (SOURCE, (64, 63)),
        ] {
            let bad = trial(source, output);
            assert!(!pair_matches(&gpu, &memory, 3, bad, bad));
        }
    }

    #[test]
    fn pair_matches_rejects_roi_readbacks_bad_pitch_and_extra_readbacks() {
        let same = trial(SOURCE, OUTPUT);
        let gpu = repeated(3, sample(gpu_traffic(OUTPUT), false));
        let source_bytes = payload_bytes(Format::Bgra, SOURCE.0, SOURCE.1).unwrap();
        let output_bytes = payload_bytes(Format::Nv12, OUTPUT.0, OUTPUT.1).unwrap();

        let mut roi_small = Traffic::default();
        assert_eq!(roi_small.readback(Format::Bgra, 32, 32, 128), Some(()));
        assert_eq!(roi_small.convert_cpu(Format::Nv12, OUTPUT.0, OUTPUT.1), Some(()));
        assert!(!pair_matches(&gpu, &repeated(3, sample(roi_small, false)), 3, same, same));

        let mut roi_columns = Traffic::default();
        assert_eq!(roi_columns.readback(Format::Bgra, 32, SOURCE.1, 256), Some(()));
        assert_eq!(roi_columns.convert_cpu(Format::Nv12, OUTPUT.0, OUTPUT.1), Some(()));
        assert!(!pair_matches(&gpu, &repeated(3, sample(roi_columns, false)), 3, same, same));

        let tight = memory_traffic(SOURCE, OUTPUT, 256);
        let padded = memory_traffic(SOURCE, OUTPUT, 320);
        assert!(pair_matches(&gpu, &repeated(3, sample(padded, false)), 3, same, same));

        let mut extra_padding = tight;
        extra_padding.padded_bytes = source_bytes + 4 * u64::from(SOURCE.1);
        assert!(pair_matches(&gpu, &repeated(3, sample(extra_padding, false)), 3, same, same));

        for padded_bytes in [
            0,
            source_bytes - 1,
            source_bytes - 4,
            source_bytes - 256,
            source_bytes + 16,
            (u64::from(u32::MAX) + 1) * u64::from(SOURCE.1),
        ] {
            let bad = Traffic { padded_bytes, ..tight };
            assert!(!pair_matches(&gpu, &repeated(3, sample(bad, false)), 3, same, same));
        }

        let mut doubled = tight;
        assert_eq!(doubled.readback(Format::Bgra, SOURCE.0, SOURCE.1, 256), Some(()));
        assert!(!pair_matches(&gpu, &repeated(3, sample(doubled, false)), 3, same, same));

        let inflated = Traffic {
            readbacks: 1,
            readback_bytes: source_bytes * 2,
            padded_bytes: source_bytes * 2,
            conversions: 1,
            converted_bytes: output_bytes,
            cpu_conversions: 1,
            ..Traffic::default()
        };
        assert!(!pair_matches(&gpu, &repeated(3, sample(inflated, false)), 3, same, same));

        let mut gpu_readback = gpu.clone();
        gpu_readback[1].traffic.readbacks = 1;
        assert!(!pair_matches(&gpu_readback, &repeated(3, sample(tight, false)), 3, same, same));
        let mut gpu_readback_bytes = gpu.clone();
        gpu_readback_bytes[0].traffic.readback_bytes = 1;
        assert!(!pair_matches(&gpu_readback_bytes, &repeated(3, sample(tight, false)), 3, same, same));
        let mut gpu_padded = gpu.clone();
        gpu_padded[2].traffic.padded_bytes = 64;
        assert!(!pair_matches(&gpu_padded, &repeated(3, sample(tight, false)), 3, same, same));
    }

    #[test]
    fn pair_matches_requires_output_nv12_conversion_and_resize_proof() {
        let same = trial(SOURCE, OUTPUT);
        let scaled = trial(SOURCE, SCALED);
        let gpu = repeated(3, sample(gpu_traffic(OUTPUT), false));
        let gpu_scaled = repeated(3, sample(gpu_traffic(SCALED), false));
        let memory_resized = memory_traffic(SOURCE, SCALED, 256);
        assert!(pair_matches(&gpu_scaled, &repeated(3, sample(memory_resized, true)), 3, scaled, scaled));

        let mut wrong_format = Traffic::default();
        assert_eq!(wrong_format.readback(Format::Bgra, SOURCE.0, SOURCE.1, 256), Some(()));
        assert_eq!(wrong_format.convert_cpu(Format::Bgra, OUTPUT.0, OUTPUT.1), Some(()));
        assert!(!pair_matches(&gpu, &repeated(3, sample(wrong_format, false)), 3, same, same));

        let output_nv12 = payload_bytes(Format::Nv12, OUTPUT.0, OUTPUT.1).unwrap();
        let mut readback_only = Traffic::default();
        assert_eq!(readback_only.readback(Format::Bgra, SOURCE.0, SOURCE.1, 256), Some(()));
        readback_only.cpu_conversions = 1;
        for (conversions, converted_bytes) in [
            (0, 0),
            (1, 0),
            (1, output_nv12 - 2),
            (1, payload_bytes(Format::Bgra, OUTPUT.0, OUTPUT.1).unwrap()),
            (1, payload_bytes(Format::Fp16, OUTPUT.0, OUTPUT.1).unwrap()),
            (2, output_nv12 * 2),
            (2, output_nv12),
        ] {
            let bad = Traffic { conversions, converted_bytes, ..readback_only };
            assert!(!pair_matches(&gpu, &repeated(3, sample(bad, false)), 3, same, same));
        }

        let gpu_nv12 = gpu_traffic(OUTPUT);
        let tight = repeated(3, sample(memory_traffic(SOURCE, OUTPUT, 256), false));
        for (conversions, converted_bytes) in [
            (0, 0),
            (1, 0),
            (1, output_nv12 - 2),
            (1, payload_bytes(Format::Bgra, OUTPUT.0, OUTPUT.1).unwrap()),
            (2, output_nv12 * 2),
        ] {
            let bad = Traffic { conversions, converted_bytes, ..gpu_nv12 };
            assert!(!pair_matches(&repeated(3, sample(bad, false)), &tight, 3, same, same));
        }

        let gpu_at_source = repeated(3, sample(gpu_traffic(SOURCE), false));
        assert!(!pair_matches(&gpu_at_source, &repeated(3, sample(memory_resized, true)), 3, scaled, scaled));

        let mut memory_at_source = Traffic::default();
        assert_eq!(memory_at_source.readback(Format::Bgra, SOURCE.0, SOURCE.1, 256), Some(()));
        assert_eq!(memory_at_source.convert_cpu(Format::Nv12, SOURCE.0, SOURCE.1), Some(()));
        assert!(!pair_matches(&gpu_scaled, &repeated(3, sample(memory_at_source, true)), 3, scaled, scaled));

        assert!(!pair_matches(&gpu_scaled, &repeated(3, sample(memory_resized, false)), 3, scaled, scaled));
        let memory_same = memory_traffic(SOURCE, OUTPUT, 256);
        assert!(!pair_matches(&gpu, &repeated(3, sample(memory_same, true)), 3, same, same));
        assert!(pair_matches(&gpu, &repeated(3, sample(memory_same, false)), 3, same, same));
        assert!(pair_matches(&gpu_scaled, &repeated(3, sample(memory_resized, true)), 3, scaled, scaled));
    }

    #[test]
    fn pair_matches_keeps_count_and_summary_guards() {
        let same = trial(SOURCE, OUTPUT);
        let gpu = repeated(3, sample(gpu_traffic(OUTPUT), false));
        let memory = repeated(3, sample(memory_traffic(SOURCE, OUTPUT, 256), false));
        assert!(pair_matches(&gpu, &memory, 3, same, same));
        assert!(!pair_matches(&gpu, &memory, 0, same, same));
        assert!(!pair_matches(&gpu, &memory, 2, same, same));
        assert!(!pair_matches(&gpu, &memory, 4, same, same));
        assert!(!pair_matches(&repeated(2, sample(gpu_traffic(OUTPUT), false)), &memory, 3, same, same));
        assert!(!pair_matches(&gpu, &repeated(2, sample(memory_traffic(SOURCE, OUTPUT, 256), false)), 3, same, same));
        let mut zero_latency = memory.clone();
        zero_latency[0].latency_us = 0;
        assert!(!pair_matches(&gpu, &zero_latency, 3, same, same));
        let mut zero_gpu_latency = gpu.clone();
        zero_gpu_latency[0].latency_us = 0;
        assert!(!pair_matches(&zero_gpu_latency, &memory, 3, same, same));
        let mut zero_output = gpu.clone();
        zero_output[0].bytes = 0;
        assert!(!pair_matches(&zero_output, &memory, 3, same, same));
    }
}
