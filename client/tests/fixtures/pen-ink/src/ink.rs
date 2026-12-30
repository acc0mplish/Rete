use windows::{
    Foundation::Point,
    UI::Input::Inking::{InkPoint, InkStrokeBuilder},
    Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
};
use windows_collections::IIterable;
use windows_numerics::Matrix3x2;

use super::Sample;

struct Apartment;

impl Drop for Apartment {
    fn drop(&mut self) {
        // The guard stays on the thread that successfully called RoInitialize.
        unsafe { RoUninitialize() };
    }
}

pub(super) fn verify(samples: &[Sample]) -> Result<(), &'static str> {
    const POINT_COUNT: usize = 64;

    let Some((release, contact)) = samples.split_last() else {
        return Err("missing synthetic stroke");
    };
    if contact.len() != POINT_COUNT
        || release.contact
        || release.pressure != 0.0
        || contact.iter().any(|sample| !sample.contact)
    {
        return Err("invalid synthetic stroke boundary");
    }

    // Balance every successful initialization, including S_FALSE. Declare
    // the guard first so WinRT objects are dropped before uninitialization.
    unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(|_| "WinRT initialization failed")?;
    let _apartment = Apartment;

    let mut points = Vec::with_capacity(POINT_COUNT);
    for (index, sample) in contact.iter().enumerate() {
        // The wire trace repeats one position. Offset X by the contact index
        // to form a nondegenerate path while preserving pressure and tilt.
        let position = Point {
            X: sample.x + index as f32,
            Y: sample.y,
        };
        let point = InkPoint::CreateInkPointWithTiltAndTimestamp(
            position,
            sample.pressure,
            sample.tilt_x,
            sample.tilt_y,
            index as u64 + 1,
        )
        .map_err(|_| "WinRT ink point creation failed")?;
        points.push(Some(point));
    }

    let points = IIterable::<InkPoint>::from(points);
    let builder = InkStrokeBuilder::new().map_err(|_| "WinRT ink builder unavailable")?;
    let stroke = builder
        .CreateStrokeFromInkPoints(&points, Matrix3x2::identity())
        .map_err(|_| "WinRT ink stroke creation failed")?;
    let observed = stroke
        .GetInkPoints()
        .map_err(|_| "WinRT ink stroke readback failed")?;
    let observed_count = observed
        .Size()
        .map_err(|_| "WinRT ink point count unavailable")?;
    if observed_count != POINT_COUNT as u32 {
        return Err("WinRT ink stroke length mismatch");
    }

    // The release ends the stroke and has no corresponding InkPoint.
    for (index, sample) in contact.iter().enumerate() {
        let point = observed
            .GetAt(index as u32)
            .map_err(|_| "WinRT ink point readback failed")?;
        let pressure = point
            .Pressure()
            .map_err(|_| "WinRT ink pressure unavailable")?;
        let tilt_x = point.TiltX().map_err(|_| "WinRT ink X tilt unavailable")?;
        let tilt_y = point.TiltY().map_err(|_| "WinRT ink Y tilt unavailable")?;
        if (pressure, tilt_x, tilt_y) != (sample.pressure, sample.tilt_x, sample.tilt_y) {
            return Err("WinRT ink pressure or tilt mismatch");
        }
    }

    Ok(())
}
