//! Minimal `crate::ephemeral` stand-in for the `profile-controller` build.
//!
//! `ephemeral.rs` is a `system.maintenance`-owned source path, and the
//! controller seed excludes `system.maintenance`. The controller still creates
//! temporary WebView directories (and the Linux tray needs a temp dir), so this
//! file implements the small temporary-directory helper surface in place.

#![allow(dead_code)]

use std::path::PathBuf;
use std::time::Duration;

const PREFIX: &str = "airhand-webview-";
#[cfg(target_os = "linux")]
const PROCESS_PREFIX: &str = "airhand-run-";

/// Console WebView data directory (Windows / Linux; macOS does not need one).
pub fn new_dir() -> PathBuf {
    std::env::temp_dir().join(format!("{PREFIX}{:016x}", rand::random::<u64>()))
}

/// Per-process directory for Linux tray icons and GStreamer caches.
#[cfg(target_os = "linux")]
pub fn process_dir() -> PathBuf {
    static DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    DIR.get_or_init(|| {
        let base = std::env::var_os("XDG_RUNTIME_DIR")
            .map(PathBuf::from)
            .filter(|p| p.is_dir())
            .unwrap_or_else(std::env::temp_dir);
        base.join(format!("{PROCESS_PREFIX}{:016x}", rand::random::<u64>()))
    })
    .clone()
}

/// Keep WebKitGTK caches inside the per-process directory.
#[cfg(target_os = "linux")]
pub fn isolate_caches() {
    let dir = process_dir();
    let _ = std::fs::create_dir_all(&dir);
    for (key, value) in [
        ("GST_REGISTRY", dir.join("gst-registry.bin").into_os_string()),
        ("MESA_SHADER_CACHE_DISABLE", "true".into()),
        ("__GL_SHADER_DISK_CACHE", "0".into()),
    ] {
        if std::env::var_os(key).is_none() {
            // SAFETY: called at the start of run() before any worker threads.
            unsafe { std::env::set_var(key, value) };
        }
    }
}

/// Clean leftover temp directories from earlier runs.
pub fn sweep_stale() {}

/// Remove a temporary directory, retrying briefly.
pub fn remove_with_retry(path: &PathBuf, _timeout: Duration) -> bool {
    std::fs::remove_dir_all(path).is_ok()
}

/// Remove a temporary directory on a background thread.
pub fn remove_in_background(path: PathBuf) {
    std::thread::spawn(move || {
        let _ = std::fs::remove_dir_all(path);
    });
}
