use super::*;
use semver::Version;

#[path = "macos_identity.rs"]
mod macos_identity;
use macos_identity::{Fingerprint, Incoming, fingerprint};

type Verify = fn(&Path, &Version) -> Result<(), String>;

enum Backup {
    Original(io::Result<Fingerprint>),
    #[cfg(test)]
    Marker,
}

pub(in super::super) struct Verified<'a> {
    swap: &'a Swap,
    pub(super) new: Directory,
    incoming: Incoming,
    expected: Version,
    verify: Verify,
    backup: Backup,
}

fn verified_fingerprint(
    original: &Directory,
    path: &Path,
    expected: Option<&Fingerprint>,
) -> io::Result<Fingerprint> {
    let before = fingerprint(original)?;
    let mismatch = || io::Error::other("original executable fingerprint mismatch");
    if expected.is_some_and(|expected| *expected != before) {
        return Err(mismatch());
    }
    let running = crate::config::VERSION.parse::<Version>().map_err(io::Error::other)?;
    super::super::macos::verify_bundle(path, &running).map_err(io::Error::other)?;
    if fingerprint(original)? != before {
        return Err(mismatch());
    }
    Ok(before)
}

impl Swap {
    pub(in super::super) fn verify(&self, expected: Version) -> Result<Verified<'_>, String> {
        self.pin_and_verify(expected, super::super::macos::verify_bundle, Incoming::capture, || {
            Backup::Original(self.verify_original(&self.original.path, |path| {
                verified_fingerprint(&self.original, path, None)
            }))
        })
    }

    fn pin_and_verify(
        &self,
        expected: Version,
        verify: Verify,
        capture: fn(&Directory) -> Result<Incoming, String>,
        capture_backup: impl FnOnce() -> Backup,
    ) -> Result<Verified<'_>, String> {
        let new = Directory::open(&self.staged()).map_err(|e| format!("staged app: {e}"))?;
        let check = || {
            self.parent.check().and_then(|()| self.work.check())
                .and_then(|()| new.check()).map_err(|e| format!("staged app: {e}"))
        };
        check()?;
        let incoming = capture(&new)?;
        verify(&new.path, &expected)?;
        incoming.check(&new)?;
        check()?;
        let backup = capture_backup();
        Ok(Verified { swap: self, new, incoming, expected, verify, backup })
    }

    #[cfg(test)]
    pub(super) fn install_fixture(
        &self,
        schedule: impl FnOnce() -> Result<(), String>,
        before: impl FnMut(Step) -> io::Result<()>,
    ) -> Result<(), String> {
        self.verify_fixture(fixture_check)?.install_with(schedule, before)
    }

    #[cfg(test)]
    pub(super) fn verify_fixture(&self, verify: Verify) -> Result<Verified<'_>, String> {
        self.pin_and_verify(Version::new(1, 0, 0), verify, |_| Ok(Incoming::Marker), || Backup::Marker)
    }
}

#[cfg(test)]
pub(super) fn fixture_check(path: &Path, expected: &Version) -> Result<(), String> {
    assert_eq!(expected, &Version::new(1, 0, 0));
    match fs::read_to_string(path.join("version")).as_deref() {
        Ok("new") => Ok(()),
        _ => Err("invalid fixture".into()),
    }
}

impl Verified<'_> {
    pub(super) fn verify_incoming(&self, path: &Path) -> Result<(), String> {
        self.incoming.check(&self.new)?;
        (self.verify)(path, &self.expected)?;
        self.incoming.check(&self.new)
    }

    pub(super) fn verify_backup(&self, path: &Path) -> io::Result<()> {
        match &self.backup {
            Backup::Original(Ok(expected)) => {
                verified_fingerprint(&self.swap.original, path, Some(expected)).map(|_| ())
            }
            Backup::Original(Err(e)) => {
                Err(io::Error::other(format!("original executable fingerprint unavailable: {e}")))
            }
            #[cfg(test)]
            Backup::Marker => {
                if fs::read_to_string(path.join("version"))? == "previous" {
                    Ok(())
                } else {
                    Err(io::Error::other("invalid backup fixture"))
                }
            }
        }
    }

    pub(in super::super) fn install(
        self,
        schedule: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        self.install_with(schedule, |_| Ok(()))
    }

    fn install_with(
        self,
        schedule: impl FnOnce() -> Result<(), String>,
        mut before: impl FnMut(Step) -> io::Result<()>,
    ) -> Result<(), String> {
        let swap = self.swap;
        let new = &self.new;
        let staged = &new.path;
        let old = swap.work.path.join(&swap.old_name);
        let verify_backup = |path: &Path| self.verify_backup(path);
        let moved = before(Step::MoveOld).and_then(|()| {
            swap.original.check()?;
            new.check()?;
            swap.parent.move_to(&swap.name, &swap.work, &swap.old_name)
        });
        if let Err(e) = moved {
            swap.clean(staged, new.id);
            return Err(format!("can't move the current app aside: {e}"));
        }
        let promoted = before(Step::Promote).and_then(|()| {
            swap.check_backup()?;
            swap.publish(&swap.staged_name, new.id)
        });
        if let Err(e) = promoted {
            return Err(swap.recover(
                format!("can't promote the staged app: {e}"), &self, false, before,
            ));
        }
        let check = || swap.check_promoted(new.id)
            .map_err(|e| format!("can't hand off the promoted app: {e}"));
        let validation = check()
            .and_then(|()| self.verify_incoming(&swap.original.path))
            .and_then(|()| check());
        if let Err(failure) = validation {
            // A failed validation must never take the scheduling rollback's put-back path.
            let withdrawn = before(Step::Withdraw).and_then(|()| {
                swap.verify_original(&old, verify_backup)?;
                swap.check_promoted(new.id)?;
                swap.parent.move_to(&swap.name, &swap.work, &swap.staged_name)
            });
            if let Err(e) = withdrawn {
                return Err(format!(
                    "{failure}; recovery failed: {e}; inspect app {}, backup candidate {}, staged candidate {}",
                    swap.original.path.display(), old.display(), staged.display()
                ));
            }
            return Err(swap.recover(failure, &self, false, before));
        }
        if let Err(failure) = schedule() {
            return Err(swap.recover(failure, &self, true, before));
        }
        if swap.check_promoted(new.id).is_ok() {
            swap.clean(&old, swap.original.id);
        } else {
            tracing::warn!(backup = %old.display(), "app changed during restart handoff; retaining backup");
        }
        Ok(())
    }
}
