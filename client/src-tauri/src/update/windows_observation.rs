use super::{Done, UpdateProblem};

const ERROR_ELEVATION_REQUIRED: u32 = 740;

pub(super) fn observe<H>(
    handle: Option<H>,
    wait: impl FnOnce(&H) -> bool,
    exit: impl FnOnce(&H) -> Option<u32>,
    close: impl FnOnce(H),
) -> Result<Done, UpdateProblem> {
    let code = handle.and_then(|handle| {
        let code = if wait(&handle) { exit(&handle) } else { None };
        close(handle);
        code
    });
    match code {
        Some(0) => Ok(Done::InstallerExited),
        Some(ERROR_ELEVATION_REQUIRED) => Err(UpdateProblem::Declined),
        Some(code) => {
            tracing::warn!(code, "the installer failed");
            Err(UpdateProblem::Install {
                detail: format!("the installer exited with code {code}"),
            })
        }
        None => Err(UpdateProblem::Install {
            detail: "could not confirm installer exit".into(),
        }),
    }
}
