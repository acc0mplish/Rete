#![cfg(test)]
//! Regression fixture for #179: real capture events must be paired through `pair_matches`.

use super::{gpu_events, gpu_probe};

const RUNS: usize = 3;
const SOURCE: (u32, u32) = (1920, 1080);
const NATIVE: (u32, u32) = (1920, 1080);
const RESIZED: (u32, u32) = (1280, 720);
const ROW_PITCH: u32 = 8000;
const ADAPTER: u64 = 0x10DE_0001;
const MFT: u128 = 0x0001_0000_0001;
const CASES: [((u32, u32), bool); 2] = [(NATIVE, false), (RESIZED, true)];

fn trial(source: (u32, u32), output: (u32, u32)) -> gpu_probe::Trial {
    gpu_probe::Trial { source, output, adapter: Some(ADAPTER), mft: Some(MFT) }
}

fn capture_runs(run: impl Fn()) -> Option<Vec<gpu_probe::Sample>> {
    (0..RUNS)
        .map(|index| {
            let ((), traffic, resized) = gpu_events::capture(|| run())?;
            Some(gpu_probe::Sample {
                latency_us: 10 + index as u64,
                cpu_100ns: 0,
                bytes: 1_024,
                traffic,
                resized,
            })
        })
        .collect()
}

fn valid_gpu(output: (u32, u32)) -> Vec<gpu_probe::Sample> {
    capture_runs(|| gpu_events::gpu_nv12(output.0, output.1)).expect("GPU control capture")
}

fn valid_memory(output: (u32, u32), resized: bool) -> Vec<gpu_probe::Sample> {
    capture_runs(|| {
        gpu_events::raw_readback(SOURCE.0, SOURCE.1, ROW_PITCH);
        if resized {
            gpu_events::cpu_resize();
        }
        gpu_events::cpu_nv12(output.0, output.1);
    })
    .expect("memory control capture")
}

fn gpu_rejected(
    gpu: Option<Vec<gpu_probe::Sample>>,
    memory: &[gpu_probe::Sample],
    trial: gpu_probe::Trial,
) -> bool {
    match gpu {
        Some(gpu) => !gpu_probe::pair_matches(&gpu, memory, RUNS, trial, trial),
        None => true,
    }
}

fn memory_rejected(
    gpu: &[gpu_probe::Sample],
    memory: Option<Vec<gpu_probe::Sample>>,
    trial: gpu_probe::Trial,
) -> bool {
    match memory {
        Some(memory) => !gpu_probe::pair_matches(gpu, &memory, RUNS, trial, trial),
        None => true,
    }
}

#[test]
fn positive_controls_native_and_resized_pair_matches() {
    for (output, resized) in CASES {
        let trial = trial(SOURCE, output);
        let gpu = valid_gpu(output);
        let memory = valid_memory(output, resized);
        let nv12 = gpu_probe::payload_bytes(gpu_probe::Format::Nv12, output.0, output.1)
            .expect("valid NV12 output");
        let bgra = gpu_probe::payload_bytes(gpu_probe::Format::Bgra, SOURCE.0, SOURCE.1)
            .expect("valid BGRA source");

        for sample in &gpu {
            assert_eq!(sample.traffic.readbacks, 0);
            assert_eq!(sample.traffic.conversions, 1);
            assert_eq!(sample.traffic.converted_bytes, nv12);
            assert!(!sample.resized);
        }
        for sample in &memory {
            assert_eq!(sample.traffic.readbacks, 1);
            assert_eq!(sample.traffic.readback_bytes, bgra);
            assert_eq!(sample.traffic.conversions, 1);
            assert_eq!(sample.traffic.converted_bytes, nv12);
            assert_eq!(sample.resized, resized);
        }
        assert!(gpu_probe::pair_matches(&gpu, &memory, RUNS, trial, trial));
    }
}

#[test]
fn cpu_only_zero_readback_rejected_as_gpu() {
    for (output, resized) in CASES {
        let trial = trial(SOURCE, output);
        let memory = valid_memory(output, resized);
        let gpu = capture_runs(|| gpu_events::cpu_nv12(output.0, output.1));
        assert!(
            gpu_rejected(gpu, &memory, trial),
            "CPU-only zero-readback evidence for {output:?} must not pass as GPU"
        );
    }
}

#[test]
fn gpu_only_conversion_with_valid_readback_rejected_on_memory() {
    for (output, resized) in CASES {
        let trial = trial(SOURCE, output);
        let gpu = valid_gpu(output);
        let memory = capture_runs(|| {
            gpu_events::raw_readback(SOURCE.0, SOURCE.1, ROW_PITCH);
            if resized {
                gpu_events::cpu_resize();
            }
            gpu_events::gpu_nv12(output.0, output.1);
        });
        assert!(
            memory_rejected(&gpu, memory, trial),
            "GPU-only conversion evidence for {output:?} must not pass as memory"
        );
    }
}

#[test]
fn gpu_side_cpu_resize_rejected() {
    for (output, resized) in CASES {
        let trial = trial(SOURCE, output);
        let memory = valid_memory(output, resized);
        let gpu = capture_runs(|| {
            gpu_events::gpu_nv12(output.0, output.1);
            gpu_events::cpu_resize();
        });
        assert!(
            gpu_rejected(gpu, &memory, trial),
            "GPU-side cpu_resize for {output:?} must be rejected"
        );
    }
}

#[test]
fn gpu_side_upload_rejected() {
    for (output, resized) in CASES {
        let trial = trial(SOURCE, output);
        let memory = valid_memory(output, resized);
        let gpu = capture_runs(|| {
            gpu_events::gpu_nv12(output.0, output.1);
            gpu_events::upload(SOURCE.0, SOURCE.1);
        });
        assert!(
            gpu_rejected(gpu, &memory, trial),
            "GPU-side upload for {output:?} must be rejected"
        );
    }
}

#[test]
fn gpu_conversion_swapped_dimensions_rejected() {
    let memory = valid_memory(NATIVE, false);
    let control = valid_gpu(NATIVE);
    let control_trial = || trial(SOURCE, NATIVE);
    assert!(
        gpu_probe::pair_matches(&control, &memory, RUNS, control_trial(), control_trial()),
        "valid NATIVE GPU control must pair"
    );
    let swapped = capture_runs(|| gpu_events::gpu_nv12(NATIVE.1, NATIVE.0))
        .expect("swapped GPU conversion capture");
    assert_eq!(swapped[0].traffic.converted_bytes, control[0].traffic.converted_bytes);
    assert!(
        !gpu_probe::pair_matches(&swapped, &memory, RUNS, control_trial(), control_trial()),
        "GPU conversion with NATIVE width/height swapped at equal area must be rejected"
    );
}

#[test]
fn cpu_output_swapped_resize_dimensions_rejected() {
    let gpu = valid_gpu(RESIZED);
    let control = valid_memory(RESIZED, true);
    let control_trial = || trial(SOURCE, RESIZED);
    assert!(
        gpu_probe::pair_matches(&gpu, &control, RUNS, control_trial(), control_trial()),
        "valid RESIZED memory control must pair with valid GPU evidence"
    );
    let swapped = capture_runs(|| {
        gpu_events::raw_readback(SOURCE.0, SOURCE.1, ROW_PITCH);
        gpu_events::cpu_resize();
        gpu_events::cpu_nv12(RESIZED.1, RESIZED.0);
    })
    .expect("swapped CPU output capture");
    assert_eq!(swapped[0].traffic.readback_bytes, control[0].traffic.readback_bytes);
    assert_eq!(swapped[0].traffic.converted_bytes, control[0].traffic.converted_bytes);
    assert_eq!(swapped[0].resized, control[0].resized);
    assert!(
        !gpu_probe::pair_matches(&gpu, &swapped, RUNS, control_trial(), control_trial()),
        "CPU NV12 output with RESIZED width/height swapped must be rejected"
    );
}

#[test]
fn swapped_readback_source_dimensions_rejected() {
    let gpu = valid_gpu(NATIVE);
    let control = valid_memory(NATIVE, false);
    let control_trial = || trial(SOURCE, NATIVE);
    assert!(
        gpu_probe::pair_matches(&gpu, &control, RUNS, control_trial(), control_trial()),
        "valid NATIVE readback control must pair"
    );
    let wrong_source = capture_runs(|| {
        gpu_events::raw_readback(SOURCE.1, SOURCE.0, ROW_PITCH);
        gpu_events::cpu_nv12(NATIVE.0, NATIVE.1);
    })
    .expect("swapped readback source capture");
    assert_eq!(wrong_source[0].traffic.readback_bytes, control[0].traffic.readback_bytes);
    assert_eq!(wrong_source[0].resized, control[0].resized);
    assert!(
        !gpu_probe::pair_matches(&gpu, &wrong_source, RUNS, control_trial(), control_trial()),
        "readback with SOURCE width/height swapped, same bytes and ROW_PITCH must be rejected"
    );
}

#[test]
fn absent_conversion_rejected_on_either_path() {
    for (output, resized) in CASES {
        let trial = trial(SOURCE, output);
        let gpu = valid_gpu(output);
        let memory_control = valid_memory(output, resized);
        let memory_without_conversion = capture_runs(|| {
            gpu_events::raw_readback(SOURCE.0, SOURCE.1, ROW_PITCH);
            if resized {
                gpu_events::cpu_resize();
            }
        });
        assert!(
            memory_rejected(&gpu, memory_without_conversion, trial),
            "memory evidence without conversion for {output:?} must be rejected"
        );
        let gpu_without_conversion = capture_runs(|| {});
        assert!(
            gpu_rejected(gpu_without_conversion, &memory_control, trial),
            "GPU evidence without conversion for {output:?} must be rejected"
        );
    }
}
