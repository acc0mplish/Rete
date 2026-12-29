use std::{
    env,
    fs::{self, OpenOptions},
    io::Write,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::Instant,
};

use anyhow::{Context, Result, ensure};
use rete_proto::session::{Codec, QualitySettings};

use super::super::Encoder;
use crate::host::capture::Frame;

const WIDTH: u32 = 254;
const HEIGHT: u32 = 130;

fn test_card() -> Frame {
    let mut pixels = vec![255; (WIDTH * HEIGHT * 4) as usize];
    for y in 0..HEIGHT {
        for x in 0..WIDTH {
            let color = match (x, y) {
                (65, 16..=95) => [0, 0, 255, 255],
                (81, 16..=95) => [255, 0, 0, 255],
                // A small green E with single-pixel strokes.
                (103, 32..=42) | (104..=109, 32 | 37 | 42) => [0, 255, 0, 255],
                (160..=207, 48..=95) => [32, 32, 32, 255],
                _ => continue,
            };
            let offset = ((y * WIDTH + x) * 4) as usize;
            pixels[offset..offset + 4].copy_from_slice(&color);
        }
    }
    Frame::from_pixels(WIDTH, HEIGHT, pixels, Instant::now())
}

fn private_output() -> Result<PathBuf> {
    let path = PathBuf::from(env::var_os("RETE_AV1_HIGH_FIXTURE_DIR")
        .context("set RETE_AV1_HIGH_FIXTURE_DIR to an empty private directory")?);
    ensure!(path.is_absolute() && path.canonicalize()?.as_os_str() == path.as_os_str(),
        "fixture directory must be a canonical absolute path");
    let metadata = fs::symlink_metadata(&path)?;
    ensure!(metadata.is_dir() && metadata.mode() & 0o7777 == 0o700 &&
        metadata.uid() == unsafe { libc::geteuid() }, "fixture directory must be owned and mode 0700");
    ensure!(path.read_dir()?.next().is_none(), "fixture directory must be empty");
    Ok(path)
}

fn write_frame(path: &Path, frame: &[u8]) -> Result<()> {
    OpenOptions::new().write(true).create_new(true).mode(0o600)
        .open(path)?.write_all(frame)?;
    Ok(())
}

#[test]
#[ignore = "writes synthetic bitstreams to an explicit private fixture directory"]
fn export_native_av1_high_delivery() -> Result<()> {
    let output = private_output()?;
    let card = test_card();
    let mut settings = QualitySettings {
        codec: Codec::AV1High,
        fps: 30,
        max_short: 0,
        ..Default::default()
    };
    let mut high = Encoder::new(&card, &settings, 15_000, false, false)?;
    assert_eq!(high.info().codec, Codec::AV1High);
    assert_eq!(high.info().name, "libaom AV1 4:4:4");
    assert!(!high.info().hardware && !high.uses_gpu());
    let color = high.encode(&card, true)?.context("missing High frame")?;

    settings.codec = Codec::H264;
    assert!(!high.compatible(&card, &settings));
    let mut sdr = Encoder::new(&card, &settings, 15_000, false, false)?;
    assert_eq!(sdr.info().codec, Codec::H264);
    assert_eq!(sdr.info().name, "OpenH264");
    assert!(!sdr.info().hardware && !sdr.uses_gpu());
    let fallback = sdr.encode(&card, true)?.context("missing SDR frame")?;
    ensure!(color.key && fallback.key, "fixture frames must decode independently");
    write_frame(&output.join("high.obu"), &color.data)?;
    write_frame(&output.join("sdr.h264"), &fallback.data)?;
    Ok(())
}
