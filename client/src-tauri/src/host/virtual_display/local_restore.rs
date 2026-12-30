use super::{
    Displays, Monitor, QDC_ALL_PATHS, SDC_APPLY, SDC_USE_DATABASE_CURRENT, SetDisplayConfig,
    active, query, source_mode,
};
use crate::host::virtual_display::{
    device,
    plan::Plan,
    restore_guard::{LocalLayout, Purpose, RestoreOutcome, owned_disable, restore_local},
};
use anyhow::{Result, ensure};
use std::cell::Cell;

fn inspect() -> Result<(LocalLayout, bool)> {
    let cfg = query(QDC_ALL_PATHS)?;
    let mut displays = Displays::new();
    let (mut viable, mut connected, mut uncertain) = (false, false, false);
    for path in &cfg.paths {
        let available = path.targetInfo.targetAvailable.as_bool();
        let active = active(path);
        if (!available && !active) || displays.is_virtual(path) {
            continue;
        }
        if displays.dedicated(path).is_none() {
            uncertain = true;
            continue;
        }
        match (displays.monitor(path), available, active) {
            (Monitor::Other, true, true)
                if source_mode(&cfg, path).is_some_and(|m| m.width > 0 && m.height > 0) =>
            {
                viable = true;
            }
            (Monitor::Other, true, false) => connected = true,
            (Monitor::Missing, _, false) => {}
            _ => uncertain = true,
        }
    }
    let layout = if viable {
        LocalLayout::Viable
    } else if uncertain {
        LocalLayout::Uncertain
    } else if connected {
        LocalLayout::NeedsRecovery
    } else {
        LocalLayout::NoPhysical
    };
    Ok((layout, uncertain))
}

pub(in crate::host::virtual_display) fn local_layout() -> LocalLayout {
    inspect().map_or(LocalLayout::Uncertain, |(layout, _)| layout)
}

pub(in crate::host::virtual_display) fn cleanup_observable(purpose: Purpose) -> bool {
    use LocalLayout::*;
    inspect().is_ok_and(|(layout, uncertain)| {
        !uncertain
            && match purpose {
                Purpose::Departure => layout == Viable,
                Purpose::Resolution => layout == NoPhysical,
                Purpose::ManualLayout => matches!(layout, Viable | NoPhysical),
                Purpose::RestorePrivacy => false,
                Purpose::Planned | Purpose::Extension => true,
            }
    })
}

pub(in crate::host::virtual_display) fn recover_local(
    plan: &mut Plan,
    managed: &mut bool,
) -> Result<()> {
    let managed = Cell::from_mut(managed);
    let read_driver = || {
        let state = device::enabled();
        if matches!(state, Ok(false)) {
            managed.set(false);
        }
        state
    };
    let driver_readable = Cell::new(false);
    let disable_owned = owned_disable(managed, read_driver().ok(), || {
        ensure!(read_driver()? && managed.get(), "virtual display changed during recovery");
        device::set_enabled(false)
    });
    let outcome = restore_local(
        plan,
        || {
            driver_readable.set(read_driver().is_ok());
            Ok::<_, anyhow::Error>(inspect()?.0)
        },
        disable_owned,
        || {
            // An unreadable or missing driver cannot authorize a database write.
            ensure!(driver_readable.get(), "virtual display driver state is unavailable");
            let status = unsafe { SetDisplayConfig(None, None, SDC_APPLY | SDC_USE_DATABASE_CURRENT) };
            ensure!(status == 0, "SetDisplayConfig(SDC_USE_DATABASE_CURRENT) failed ({status})");
            Ok(())
        },
        || device::set_isolated(false),
    )?;
    match outcome {
        RestoreOutcome::Preserved => tracing::info!("preserved the active local display layout"),
        RestoreOutcome::Restored => tracing::info!("verified the recovered local display layout"),
        RestoreOutcome::Deferred(layout) => anyhow::bail!("local display topology is {layout:?}"),
    }
    Ok(())
}
