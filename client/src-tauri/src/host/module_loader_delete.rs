//! Durable explicit-delete intent for module data.
//!
//! A pending delete is represented by a single empty, real directory at
//! `<root>/.deleting/<module>`. It lives outside both the live module tree and
//! the migration recovery tree. `begin` establishes that intent before any
//! recovery state or live data is removed, and only drops the intent once the
//! live directory is gone. `resume` completes a pending delete only when a
//! valid intent directory already exists, so an absent marker never deletes
//! live data. All callers hold the existing per-module lock.

use std::ffi::OsStr;
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

use super::{ModuleId, ModuleLoader, entry_exists, remove_path};

const DELETING_DIR: &str = ".deleting";

/// Starts (or retries) an explicit module data deletion. Returns whether the
/// module had live data, recovery state or a pending delete intent.
pub(super) fn begin(
    loader: &ModuleLoader,
    module: &ModuleId,
    dir: &Path,
) -> Result<bool, String> {
    let (deleting, marker) = validate_layout(loader, module, dir)?;
    let root_exists = validate_real_dir(&loader.root, "module loader root")?;
    let deleting_exists = if root_exists {
        validate_real_dir(&deleting, "delete intent parent")?
    } else {
        false
    };
    let had_marker = if deleting_exists && entry_exists(&marker)? {
        validate_marker(&marker)?;
        true
    } else {
        false
    };
    let live_existed = validate_real_dir(dir, "module directory")?;

    // Establish the durable intent before touching recovery state or live data.
    if !root_exists {
        ensure_root(&loader.root)?;
    }
    if !deleting_exists {
        ensure_deleting_parent(&deleting)?;
    }
    establish_marker(&marker, had_marker)?;

    let recovery_existed = loader.invalidate_module_recovery_state(module)?;
    remove_path(dir)?;
    remove_marker(&marker)?;
    Ok(live_existed || recovery_existed || had_marker)
}

/// Completes a pending explicit deletion. Does nothing when no valid intent
/// marker exists; otherwise clears recovery state, removes live data and only
/// then removes the intent marker.
pub(super) fn resume(
    loader: &ModuleLoader,
    module: &ModuleId,
    dir: &Path,
) -> Result<(), String> {
    let (deleting, marker) = validate_layout(loader, module, dir)?;
    if !validate_real_dir(&loader.root, "module loader root")? {
        return Ok(());
    }
    if !validate_real_dir(&deleting, "delete intent parent")? {
        return Ok(());
    }
    if !entry_exists(&marker)? {
        return Ok(());
    }
    validate_marker(&marker)?;
    validate_real_dir(dir, "module directory")?;

    let _ = loader.invalidate_module_recovery_state(module)?;
    remove_path(dir)?;
    remove_marker(&marker)?;
    Ok(())
}

fn validate_layout(
    loader: &ModuleLoader,
    module: &ModuleId,
    dir: &Path,
) -> Result<(PathBuf, PathBuf), String> {
    let name = module.as_str();
    let mut components = Path::new(name).components();
    let single_normal_component = matches!(
        components.next(),
        Some(Component::Normal(part)) if part == OsStr::new(name)
    ) && components.next().is_none();
    if !single_normal_component {
        return Err(format!("invalid module identifier {name:?}"));
    }
    let expected = loader.module_dir(module)?;
    if normalize_path(dir) != normalize_path(&expected) {
        return Err(format!(
            "module directory {} is not the live directory under loader root {} for module {name}",
            dir.display(),
            loader.root.display()
        ));
    }
    let deleting = loader.root.join(DELETING_DIR);
    let marker = deleting.join(name);
    Ok((deleting, marker))
}

fn normalize_path(path: &Path) -> PathBuf {
    let mut parts: Vec<Component<'_>> = Vec::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => match parts.last() {
                Some(Component::Normal(_)) => {
                    parts.pop();
                }
                Some(Component::RootDir) | Some(Component::Prefix(_)) => {}
                _ => parts.push(component),
            },
            other => parts.push(other),
        }
    }
    let mut normalized = PathBuf::new();
    for component in parts {
        normalized.push(component.as_os_str());
    }
    normalized
}

/// Validates that `path`, if present, is a real directory and not a symlink or
/// reparse point. Returns whether it exists.
fn validate_real_dir(path: &Path, what: &str) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if is_symlink_or_reparse(&metadata) {
                return Err(format!(
                    "unsafe {what} symlink or reparse point at {}",
                    path.display()
                ));
            }
            if !metadata.is_dir() {
                return Err(format!("unsafe {what} {} is not a directory", path.display()));
            }
            Ok(true)
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("cannot inspect {what} {}: {error}", path.display())),
    }
}

/// Validates that the pending delete marker is an empty, real directory with
/// no symlink or reparse point at the leaf.
fn validate_marker(marker: &Path) -> Result<(), String> {
    let metadata = fs::symlink_metadata(marker)
        .map_err(|error| format!("cannot inspect delete intent {}: {error}", marker.display()))?;
    if is_symlink_or_reparse(&metadata) {
        return Err(format!(
            "unsafe delete intent symlink or reparse point at {}",
            marker.display()
        ));
    }
    if !metadata.is_dir() {
        return Err(format!(
            "delete intent {} is not a directory",
            marker.display()
        ));
    }
    let mut entries = fs::read_dir(marker)
        .map_err(|error| format!("cannot read delete intent {}: {error}", marker.display()))?;
    match entries.next() {
        Some(Ok(_)) => Err(format!(
            "delete intent {} is not empty",
            marker.display()
        )),
        Some(Err(error)) => Err(format!(
            "cannot read delete intent {}: {error}",
            marker.display()
        )),
        None => Ok(()),
    }
}

fn ensure_root(root: &Path) -> Result<(), String> {
    fs::create_dir_all(root)
        .map_err(|error| format!("cannot create loader root {}: {error}", root.display()))?;
    if !validate_real_dir(root, "module loader root")? {
        return Err(format!(
            "module loader root {} was not created",
            root.display()
        ));
    }
    Ok(())
}

fn ensure_deleting_parent(deleting: &Path) -> Result<(), String> {
    match fs::create_dir(deleting) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
        Err(error) => {
            return Err(format!(
                "cannot create delete intent parent {}: {error}",
                deleting.display()
            ));
        }
    }
    if !validate_real_dir(deleting, "delete intent parent")? {
        return Err(format!(
            "delete intent parent {} was not created",
            deleting.display()
        ));
    }
    Ok(())
}

fn establish_marker(marker: &Path, had_marker: bool) -> Result<(), String> {
    if had_marker {
        return validate_marker(marker);
    }
    match fs::create_dir(marker) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
        Err(error) => {
            return Err(format!(
                "cannot create delete intent {}: {error}",
                marker.display()
            ));
        }
    }
    validate_marker(marker)
}

fn remove_marker(marker: &Path) -> Result<(), String> {
    match fs::symlink_metadata(marker) {
        Ok(_) => validate_marker(marker)?,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(format!(
                "cannot inspect delete intent {}: {error}",
                marker.display()
            ));
        }
    }
    match fs::remove_dir(marker) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!(
            "cannot remove delete intent {}: {error}",
            marker.display()
        )),
    }
}

fn is_symlink_or_reparse(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}
