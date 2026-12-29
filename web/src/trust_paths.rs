use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Component, Path, PathBuf};

use anyhow::{Result, bail};

pub(crate) struct WritePaths {
    pub(crate) relay_trust: Option<PathBuf>,
    pub(crate) identity: Option<PathBuf>,
    pub(crate) cert: Option<PathBuf>,
    pub(crate) key: Option<PathBuf>,
}

impl WritePaths {
    pub(crate) fn from_env(pinned: bool) -> Self {
        let cert = crate::env("RETE_WEB_CERT").map(PathBuf::from);
        let stored_path = |variable, filename| {
            crate::env(variable).map(PathBuf::from).or_else(|| {
                cert.as_deref()
                    .and_then(Path::parent)
                    .map(|parent| parent.join(filename))
            })
        };
        Self {
            relay_trust: if pinned {
                None
            } else {
                stored_path("RETE_SERVER_TRUST", "server-trust.txt")
            },
            identity: stored_path("RETE_WEB_IDENTITY", "controller-key.txt"),
            cert,
            key: crate::env("RETE_WEB_KEY").map(PathBuf::from),
        }
    }

    pub(crate) fn check(&self, organization: Option<&Path>) -> Result<()> {
        let Some(organization) = organization else {
            return Ok(());
        };
        let tls = self.cert.as_deref().zip(self.key.as_deref());
        for (variable, output) in [
            ("RETE_SERVER_TRUST", self.relay_trust.as_deref()),
            ("RETE_WEB_IDENTITY", self.identity.as_deref()),
            ("RETE_WEB_CERT", tls.map(|(cert, _)| cert)),
            ("RETE_WEB_KEY", tls.map(|(_, key)| key)),
        ] {
            let Some(output) = output else { continue };
            match aliases(organization, output) {
                Ok(false) => {}
                Ok(true) => bail!("RETE_WEB_ORG_TRUST conflicts with {variable}"),
                Err(_) => bail!("cannot verify RETE_WEB_ORG_TRUST is separate from {variable}"),
            }
        }
        Ok(())
    }
}

fn aliases(organization: &Path, output: &Path) -> io::Result<bool> {
    match fs::metadata(output) {
        Ok(metadata) => same_file(organization, output, &metadata),
        Err(error) if error.kind() == ErrorKind::NotFound => {
            // A writer may create missing parents before opening the file. Resolve
            // paths such as missing/../trust.json without creating those parents.
            match resolve_after_mkdir(output)? {
                Some(resolved) => same_file(organization, &resolved, &fs::metadata(&resolved)?),
                None => Ok(false),
            }
        }
        Err(error) => Err(error),
    }
}

fn resolve_after_mkdir(path: &Path) -> io::Result<Option<PathBuf>> {
    let mut resolved = PathBuf::new();
    let mut missing = 0_usize;
    for component in std::path::absolute(path)?.components() {
        match component {
            Component::Prefix(_) | Component::RootDir => resolved.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                resolved.pop();
                missing = missing.saturating_sub(1);
            }
            Component::Normal(name) => {
                resolved.push(name);
                if missing == 0 {
                    // Check the entry itself so a dangling symlink is rejected
                    // instead of being treated as a missing directory or file.
                    match fs::symlink_metadata(&resolved) {
                        Ok(_) => resolved = fs::canonicalize(&resolved)?,
                        Err(error) if error.kind() == ErrorKind::NotFound => missing = 1,
                        Err(error) => return Err(error),
                    }
                } else {
                    missing += 1;
                }
            }
        }
    }
    Ok((missing == 0).then_some(resolved))
}

#[cfg(unix)]
fn same_file(organization: &Path, _: &Path, output: &fs::Metadata) -> io::Result<bool> {
    use std::os::unix::fs::MetadataExt;

    let organization = fs::metadata(organization)?;
    Ok((organization.dev(), organization.ino()) == (output.dev(), output.ino()))
}

#[cfg(not(unix))]
fn same_file(organization: &Path, output: &Path, _: &fs::Metadata) -> io::Result<bool> {
    Ok(fs::canonicalize(organization)? == fs::canonicalize(output)?)
}
