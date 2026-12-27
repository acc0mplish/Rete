use std::ffi::OsString;
use std::io::{self, Write};

pub fn print_if_requested(
    mut args: impl Iterator<Item = OsString>,
    print: impl FnOnce() -> io::Result<()>,
) -> io::Result<bool> {
    if !args
        .next()
        .is_some_and(|arg| arg == "--print-desktop-build")
    {
        return Ok(false);
    }
    if args.next().is_some() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    print()?;
    Ok(true)
}

pub fn print() -> io::Result<()> {
    #[cfg(windows)]
    {
        use windows::Win32::Storage::FileSystem::{FILE_TYPE_UNKNOWN, GetFileType};
        use windows::Win32::System::Console::{GetStdHandle, STD_OUTPUT_HANDLE};

        // Rust's stdout can silently discard writes when the GUI process lacks a handle.
        // SAFETY: These calls only inspect the inherited handle and do not take ownership.
        let handle = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) }.map_err(io::Error::other)?;
        if unsafe { GetFileType(handle) } == FILE_TYPE_UNKNOWN {
            return Err(io::Error::last_os_error());
        }
    }

    write_line(io::stdout().lock())
}

fn write_line(mut output: impl Write) -> io::Result<()> {
    let profile = rete_entitlement::resolve_base_profile_from_features(
        cfg!(feature = "profile-controller"),
        cfg!(feature = "profile-agent"),
    );
    let value = serde_json::json!({
        "schemaVersion": 1,
        "version": env!("CARGO_PKG_VERSION"),
        "os": std::env::consts::OS,
        "profile": profile,
        "terminalExcluded": cfg!(feature = "test-no-terminal"),
        "microphoneExcluded": cfg!(feature = "test-no-mic"),
    });
    serde_json::to_writer(&mut output, &value)?;
    output.write_all(b"\n")?;
    output.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_exact_first_argument_requests_output() {
        let flag = "--print-desktop-build";
        for args in [
            &[][..],
            &["other", flag][..],
            &["--print-desktop-build=x"][..],
        ] {
            assert!(!print_if_requested(args.iter().map(OsString::from), || panic!()).unwrap());
        }
        let error =
            print_if_requested([flag, "extra"].into_iter().map(OsString::from), || panic!())
                .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert!(print_if_requested([flag].into_iter().map(OsString::from), || Ok(())).unwrap());
        let error = print_if_requested([flag].into_iter().map(OsString::from), || {
            Err(io::ErrorKind::BrokenPipe.into())
        })
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::BrokenPipe);
    }

    #[test]
    fn writes_one_line_with_only_build_metadata() {
        let mut output = Vec::new();
        write_line(&mut output).unwrap();

        assert_eq!(output.last(), Some(&b'\n'));
        assert_eq!(output.iter().filter(|&&byte| byte == b'\n').count(), 1);
        let profile = if cfg!(feature = "profile-agent") {
            "agent"
        } else if cfg!(feature = "profile-controller") {
            "controller"
        } else {
            "full"
        };
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&output).unwrap(),
            serde_json::json!({
                "schemaVersion": 1,
                "version": env!("CARGO_PKG_VERSION"),
                "os": std::env::consts::OS,
                "profile": profile,
                "terminalExcluded": cfg!(feature = "test-no-terminal"),
                "microphoneExcluded": cfg!(feature = "test-no-mic"),
            })
        );
    }
}
