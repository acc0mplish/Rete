use super::*;

impl Swap {
    fn check_dirs(&self) -> io::Result<()> {
        self.parent.check()?;
        self.work.check()
    }

    pub(super) fn check_backup(&self) -> io::Result<()> {
        self.check_dirs()?;
        let old = self.work.path.join(&self.old_name);
        require(&old, self.original.id).map_err(|e| {
            io::Error::new(e.kind(), format!("unverified backup {}: {e}", old.display()))
        })
    }

    pub(super) fn check_promoted(&self, id: Identity) -> io::Result<()> {
        self.check_backup()?;
        require(&self.original.path, id)
    }

    pub(super) fn publish(&self, name: &Path, id: Identity) -> io::Result<()> {
        self.check_dirs()?;
        require(&self.work.path.join(name), id)?;
        self.work.move_to(name, &self.parent, &self.name)?;
        self.parent.check()?;
        require(&self.original.path, id)
    }

    fn recovery_error(&self, failure: &str, error: io::Error) -> String {
        let old = self.work.path.join(&self.old_name);
        format!(
            "{failure}; recovery failed: {error}; inspect app {}, backup candidate {}, staged candidate {}",
            self.original.path.display(), old.display(), self.staged().display()
        )
    }

    pub(super) fn verify_original<T>(
        &self, path: &Path, verify: impl FnOnce(&Path) -> io::Result<T>,
    ) -> io::Result<T> {
        let check = || self.check_dirs().and_then(|()| require(path, self.original.id));
        check().and_then(|()| verify(path)).and_then(|value| check().map(|()| value)).map_err(|e| {
            io::Error::new(e.kind(), format!("unverified backup {}: {e}", path.display()))
        })
    }

    fn put_back(&self, verified: &Verified<'_>) -> io::Result<()> {
        let new = &verified.new;
        // The backup may be missing. Only the incoming directory is required here.
        let check = |path: &Path| {
            self.check_dirs()?;
            require(path, new.id)?;
            verified.verify_incoming(path).map_err(io::Error::other)?;
            self.check_dirs()?;
            require(path, new.id)
        };
        check(&new.path)?;
        self.work.move_to(&self.staged_name, &self.parent, &self.name)?;
        if let Err(error) = check(&self.original.path) {
            let retained = self.check_dirs()
                .and_then(|()| require(&self.original.path, new.id))
                .and_then(|()| self.parent.move_to(&self.name, &self.work, &self.staged_name))
                .and_then(|()| new.check());
            return Err(match retained {
                Ok(()) => error,
                Err(e) => io::Error::other(format!("{error}; unable to confirm withdrawal: {e}")),
            });
        }
        Ok(())
    }

    pub(super) fn recover(
        &self,
        failure: String,
        verified: &Verified<'_>,
        promoted: bool,
        mut before: impl FnMut(Step) -> io::Result<()>,
    ) -> String {
        let new = &verified.new;
        let verify_backup = |path: &Path| verified.verify_backup(path);
        let old = self.work.path.join(&self.old_name);
        if promoted {
            let withdrawal = self.check_promoted(new.id).and_then(|()| {
                before(Step::Withdraw)?;
                self.verify_original(&old, &verify_backup)?;
                self.check_promoted(new.id)?;
                self.parent.move_to(&self.name, &self.work, &self.staged_name)
            });
            if let Err(e) = withdrawal {
                return self.recovery_error(&failure, e);
            }
        }
        let restore = before(Step::Restore).and_then(|()| {
            if promoted {
                new.check()?;
            }
            self.verify_original(&old, &verify_backup)?;
            self.publish(&self.old_name, self.original.id)?;
            if let Err(error) = self.verify_original(&self.original.path, &verify_backup) {
                let retained = self.check_dirs().and_then(|()| self.original.check())
                    .and_then(|()| self.parent.move_to(&self.name, &self.work, &self.old_name));
                return Err(match retained {
                    Ok(()) => error,
                    Err(e) => io::Error::other(format!("{error}; unable to move backup aside: {e}")),
                });
            }
            Ok(())
        });
        if let Err(e) = restore {
            let message = self.recovery_error(&failure, e);
            if !promoted {
                return message;
            }
            // The exclusive rename checks vacancy atomically, including empty directories.
            return match self.put_back(verified) {
                Ok(()) => format!("{message}; promoted app put back at {}", self.original.path.display()),
                Err(e) => format!("{message}; promoted app put-back failed: {e}"),
            };
        }
        self.clean(&new.path, new.id);
        format!("{failure}; previous app restored")
    }
}
