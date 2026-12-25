//! Minimal `config::wayland` module for profiles that exclude
//! `platform.capture-backends` (`config/wayland.rs` is owned by that module).
//!
//! Controller/agent builds do not compile the Wayland desktop-sharing host,
//! but config parsing and the status view still reference the mode type.

#![allow(dead_code)]

use std::sync::{LazyLock, Mutex};

use anyhow::Result;
use serde::{Deserialize, Serialize};
use toml_edit::{ArrayOfTables, DocumentMut};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Portal,
    Remember,
    Wlr,
}

impl Mode {
    pub(super) fn read(_doc: &DocumentMut) -> Self {
        Mode::Portal
    }

    pub(super) fn write(self, _doc: &mut DocumentMut) {}
}

static MODE: LazyLock<Mutex<Mode>> = LazyLock::new(|| Mutex::new(Mode::Portal));

pub fn current() -> Mode {
    *MODE.lock().unwrap()
}

pub fn set(mode: Mode) -> Result<()> {
    *MODE.lock().unwrap() = mode;
    Ok(())
}

pub(super) fn keep_grants(_doc: &mut DocumentMut, _arr: &mut ArrayOfTables) {}

/// Wayland grant placeholder (unused in profile builds).
#[derive(Debug, Clone)]
pub struct Grant;
