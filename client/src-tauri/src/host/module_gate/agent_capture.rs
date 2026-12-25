//! Minimal capture module surface for the `profile-agent` build.
//!
//! `host/capture/` is owned by `core.capture-encode`/`app.remote`, which the
//! agent seed excludes. Host gate calls only the window-capture support probe.

#![allow(dead_code)]

pub mod window {
    pub fn supported() -> bool {
        false
    }
}
