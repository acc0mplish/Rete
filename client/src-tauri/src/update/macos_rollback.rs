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

    pub(super) fn recover(
        &self,
        failure: String,
        new: &Directory,
        promoted: bool,
        mut before: impl FnMut(Step) -> io::Result<()>,
    ) -> String {
        if promoted {
            let withdrawal = self.check_promoted(new.id).and_then(|()| {
                before(Step::Withdraw)?;
                self.check_promoted(new.id)?;
                self.parent.move_to(&self.name, &self.work, &self.staged_name)
            });
            if let Err(e) = withdrawal {
                return self.recovery_error(&failure, e);
            }
        }
        let restore = before(Step::Restore).and_then(|()| {
            self.check_backup()?;
            if promoted {
                new.check()?;
            }
            self.publish(&self.old_name, self.original.id)
        });
        if let Err(e) = restore {
            let message = self.recovery_error(&failure, e);
            if !promoted {
                return message;
            }
            // The exclusive rename checks vacancy atomically, including empty directories.
            return match self.publish(&self.staged_name, new.id) {
                Ok(()) => format!("{message}; promoted app put back at {}", self.original.path.display()),
                Err(e) => format!("{message}; promoted app put-back failed: {e}"),
            };
        }
        self.clean(&new.path, new.id);
        format!("{failure}; previous app restored")
    }
}
