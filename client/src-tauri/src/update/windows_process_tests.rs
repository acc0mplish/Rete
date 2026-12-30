use std::env;
use std::ffi::OsString;
use std::os::windows::io::{FromRawHandle, OwnedHandle, RawHandle};
use std::process::{self, Command, Stdio};

use windows::Win32::Foundation::{ERROR_ALREADY_EXISTS, GetLastError, WAIT_OBJECT_0};
use windows::Win32::System::Threading::{
    CreateEventW, EVENT_MODIFY_STATE, OpenEventW, OpenProcess,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, SetEvent, WaitForSingleObject,
};
use windows::core::HSTRING;

use super::{Done, UpdateProblem, windows::observe_process};

const OPT_IN: &str = "RETE_PRD857_WINDOWS_PROCESS_TEST";
const CHILD_PARENT: &str = "RETE_PRD857_CHILD_PARENT";
const CHILD_CASE: &str = "RETE_PRD857_CHILD_CASE";
const PARENT_ARGS: [&str; 3] = [
    "--ignored",
    "--exact",
    "update::install::windows_process_tests::observes_self_child",
];
const CHILD_ARGS: [&str; 3] = [
    "--ignored",
    "--exact",
    "update::install::windows_process_tests::self_child",
];
const EXIT_CODES: [u32; 4] = [0, 1, 259, 740];

fn has_exact_args(expected: [&str; 3]) -> bool {
    env::args_os().skip(1).eq(expected.map(OsString::from))
}

fn evidence_name(parent: u32, code: u32) -> HSTRING {
    HSTRING::from(format!("Local\\Rete.PRD857.{parent}.{code}"))
}

#[test]
#[ignore = "requires exact selection and RETE_PRD857_WINDOWS_PROCESS_TEST=1"]
fn observes_self_child() {
    assert!(env::var_os(CHILD_PARENT).is_none());
    assert!(has_exact_args(PARENT_ARGS), "select the exact parent test");
    assert_eq!(
        env::var(OPT_IN).as_deref(),
        Ok("1"),
        "explicit opt-in required"
    );

    for code in EXIT_CODES {
        let parent = process::id();
        let evidence = unsafe { CreateEventW(None, true, false, &evidence_name(parent, code)) }
            .expect("create child evidence event");
        let already_exists = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
        let _owned_evidence = unsafe { OwnedHandle::from_raw_handle(evidence.0 as RawHandle) };
        assert!(!already_exists, "child evidence event must be new");

        let executable = env::current_exe().expect("locate current test binary");
        let mut child = Command::new(executable)
            .args(CHILD_ARGS)
            .env_clear()
            .env(CHILD_PARENT, parent.to_string())
            .env(CHILD_CASE, code.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn exact self-child test");
        // Keep Child's own handle for an independent status check.
        let handle = unsafe {
            OpenProcess(
                PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                false,
                child.id(),
            )
        };
        let observed = handle.map(observe_process);
        let status = child.wait().expect("read self-child status");
        assert_eq!(
            unsafe { WaitForSingleObject(evidence, 0) },
            WAIT_OBJECT_0,
            "missing self-child evidence for case {code}"
        );
        assert_eq!(status.code(), Some(code as i32), "wrong self-child status");

        match (code, observed.expect("open self-child process handle")) {
            (0, Ok(Done::InstallerExited)) | (740, Err(UpdateProblem::Declined)) => {}
            (1 | 259, Err(UpdateProblem::Install { detail })) => {
                assert!(
                    detail
                        .split(|ch: char| !ch.is_ascii_digit())
                        .any(|part| part.parse::<u32>() == Ok(code)),
                    "observer omitted numeric exit status {code}"
                );
            }
            _ => panic!("wrong observer result for self-child status {code}"),
        }
    }
}

#[test]
#[ignore = "self-child only, launched by the opt-in parent"]
fn self_child() {
    assert!(has_exact_args(CHILD_ARGS), "select the exact child test");
    let parent = env::var(CHILD_PARENT)
        .ok()
        .and_then(|value| value.parse::<u32>().ok())
        .filter(|&pid| pid != 0 && pid != process::id())
        .expect("missing or invalid self-child parent");
    let code = env::var(CHILD_CASE)
        .ok()
        .and_then(|value| value.parse::<u32>().ok())
        .filter(|code| EXIT_CODES.contains(code))
        .expect("missing or invalid self-child case");
    signal_evidence(parent, code);
    process::exit(code as i32);
}

fn signal_evidence(parent: u32, code: u32) {
    let evidence = unsafe { OpenEventW(EVENT_MODIFY_STATE, false, &evidence_name(parent, code)) }
        .expect("open parent evidence event");
    let _owned_evidence = unsafe { OwnedHandle::from_raw_handle(evidence.0 as RawHandle) };
    unsafe { SetEvent(evidence) }.expect("signal parent evidence event");
}
