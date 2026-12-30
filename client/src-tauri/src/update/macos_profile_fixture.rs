use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::env;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::{LazyLock, Mutex};

const PROFILES: [&str; 3] = ["agent", "controller", "full"];
const VERSIONS: [&str; 3] = ["0.5.7", "0.5.8-local.1", "0.5.8-local.2"];
const ID: &str = crate::config::BUNDLE_ID;
const EXECUTABLE: &str = env!("CARGO_PKG_NAME");
const CODESIGN: &str = "/usr/bin/codesign";

// Signing changes the bytes. Track the signed outputs across swap renames so a
// different ad-hoc-signed executable cannot reach the metadata CLI.
type SignedBuild = (String, String, [u8; 32]);
static SIGNED_BUILDS: LazyLock<Mutex<HashSet<SignedBuild>>> = LazyLock::new(Default::default);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Index {
    schema_version: u32,
    builds: Vec<Build>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Build {
    profile: String,
    version: String,
    sha256: String,
}

fn private(meta: &fs::Metadata, mode: u32, path: &Path) {
    // SAFETY: geteuid takes no arguments and only reads the process identity.
    assert_eq!(meta.uid(), unsafe { libc::geteuid() }, "owner: {path:?}");
    assert_eq!(meta.mode() & 0o7777, mode, "permissions: {path:?}");
}

fn private_dir(path: &Path) {
    let meta = path.symlink_metadata().unwrap();
    assert!(meta.is_dir(), "expected directory: {path:?}");
    private(&meta, 0o700, path);
}

fn private_file(path: &Path, mode: u32) -> File {
    assert!(path.symlink_metadata().unwrap().is_file(), "expected file: {path:?}");
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .unwrap();
    let meta = file.metadata().unwrap();
    assert!(meta.is_file(), "expected file: {path:?}");
    private(&meta, mode, path);
    file
}

fn read_private(path: &Path, mode: u32) -> Vec<u8> {
    let mut bytes = Vec::new();
    private_file(path, mode).read_to_end(&mut bytes).unwrap();
    bytes
}

fn fixture_root() -> PathBuf {
    let root = PathBuf::from(env::var_os("RETE_MAC_PROFILE_ROOT").unwrap());
    let parent = root.parent().unwrap();
    assert_eq!(parent.parent().unwrap(), Path::new("/Volumes/DEV-Cache/Rete/tmp"));
    assert!(parent.file_name().unwrap().to_str().unwrap()
        .strip_prefix("rete-mac-recovery.").is_some_and(|suffix| !suffix.is_empty()));
    assert_eq!(root.file_name().unwrap(), "fixtures");
    assert_eq!(root.canonicalize().unwrap().as_os_str(), root.as_os_str());
    private_dir(parent);
    private_dir(&root);
    root
}

fn valid_digest(digest: &str) -> bool {
    digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

fn verified_binary(root: &Path, profile: &str, version: &str) -> Vec<u8> {
    let pin = env::var("RETE_MAC_PROFILE_SHA256").unwrap();
    assert!(valid_digest(&pin), "invalid RETE_MAC_PROFILE_SHA256");
    let raw = read_private(&root.join("index.json"), 0o600);
    assert_eq!(format!("{:x}", Sha256::digest(&raw)), pin, "fixture index digest");
    let index: Index = serde_json::from_slice(&raw).unwrap();
    assert_eq!(index.schema_version, 1);
    assert_eq!(index.builds.len(), PROFILES.len() * VERSIONS.len());
    let mut pairs = HashSet::new();
    for build in &index.builds {
        assert!(PROFILES.contains(&build.profile.as_str()));
        assert!(VERSIONS.contains(&build.version.as_str()));
        assert!(valid_digest(&build.sha256));
        assert!(pairs.insert((&build.profile, &build.version)), "duplicate fixture build");
    }
    let build = index.builds.iter().find(|b| b.profile == profile && b.version == version)
        .expect("unknown fixture build");
    let bytes = read_private(&root.join(format!("{profile}-{version}")), 0o700);
    assert_eq!(format!("{:x}", Sha256::digest(&bytes)), build.sha256, "fixture binary digest");
    bytes
}

fn scratch_parent(bundle: &Path) -> &Path {
    assert_eq!(bundle.extension().unwrap(), "app");
    let parent = bundle.parent().unwrap();
    let scratch = PathBuf::from(env::var_os("TMPDIR").unwrap());
    assert!(scratch.is_absolute());
    assert!(parent.starts_with(&scratch));
    assert_eq!(parent.canonicalize().unwrap().as_os_str(), parent.as_os_str());
    for dir in parent.ancestors().take_while(|dir| dir.starts_with(&scratch)) {
        private_dir(dir);
    }
    parent
}

fn write_new(path: &Path, mode: u32, bytes: &[u8]) {
    let mut file = OpenOptions::new().write(true).create_new(true).mode(mode).open(path).unwrap();
    file.write_all(bytes).unwrap();
    private(&file.metadata().unwrap(), mode, path);
}

fn run(command: &mut Command) -> Output {
    let output = command.output().unwrap();
    assert!(output.status.success(), "{command:?}: {}", String::from_utf8_lossy(&output.stderr));
    output
}

fn signed_build(executable: &Path, profile: &str, version: &str) -> SignedBuild {
    let mut digest = Sha256::new();
    std::io::copy(&mut private_file(executable, 0o700), &mut digest).unwrap();
    (profile.to_owned(), version.to_owned(), digest.finalize().into())
}

pub(super) fn stage(bundle: &Path, profile: &str, version: &str) {
    let root = fixture_root();
    assert!(!scratch_parent(bundle).starts_with(&root));
    let bytes = verified_binary(&root, profile, version);
    let contents = bundle.join("Contents");
    let macos = contents.join("MacOS");
    for dir in [bundle, contents.as_path(), macos.as_path()] {
        DirBuilder::new().mode(0o700).create(dir).unwrap();
        private_dir(dir);
    }
    let plist = format!(r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>{ID}</string>
<key>CFBundleExecutable</key><string>{EXECUTABLE}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>{version}</string>
</dict></plist>"#);
    write_new(&contents.join("Info.plist"), 0o600, plist.as_bytes());
    let executable = macos.join(EXECUTABLE);
    write_new(&executable, 0o700, &bytes);
    let mut sign = Command::new(CODESIGN);
    sign.args(["-s", "-", "-f", "-i", ID, "--timestamp=none"]).arg(bundle);
    // SAFETY: umask only changes the child process and is async-signal-safe.
    unsafe { sign.pre_exec(|| { libc::umask(0o077); Ok(()) }); }
    run(&mut sign);
    SIGNED_BUILDS.lock().unwrap().insert(signed_build(&executable, profile, version));
}

pub(super) fn assert_app(bundle: &Path, profile: &str, version: &str) {
    scratch_parent(bundle);
    let contents = bundle.join("Contents");
    let macos = contents.join("MacOS");
    for dir in [bundle, contents.as_path(), macos.as_path()] {
        private_dir(dir);
    }
    let plist = contents.join("Info.plist");
    private_file(&plist, 0o600);
    run(Command::new(CODESIGN).args(["--verify", "--strict", "--deep"]).arg(bundle));
    let signature = run(Command::new(CODESIGN).arg("-dv").arg(bundle));
    let signature = String::from_utf8(signature.stderr).unwrap();
    assert!(signature.lines().any(|line| line == "Signature=adhoc"));
    assert!(signature.lines().any(|line| line.strip_prefix("Identifier=") == Some(ID)));
    for (key, expected) in [
        ("CFBundleIdentifier", ID),
        ("CFBundleExecutable", EXECUTABLE),
        ("CFBundlePackageType", "APPL"),
        ("CFBundleShortVersionString", version),
    ] {
        let field = run(Command::new("/usr/bin/plutil").args(["-extract", key, "raw", "-o", "-"]).arg(&plist));
        assert_eq!(String::from_utf8(field.stdout).unwrap().trim_end_matches('\n'), expected, "{key}");
    }
    let executable = macos.join(EXECUTABLE);
    assert!(SIGNED_BUILDS.lock().unwrap().contains(&signed_build(&executable, profile, version)),
        "executable does not match a verified, signed fixture");
    let build = run(Command::new(executable).env_clear().arg("--print-desktop-build"));
    let build: serde_json::Value = serde_json::from_slice(&build.stdout).unwrap();
    assert_eq!(build["schemaVersion"], 1);
    assert_eq!(build["profile"], profile);
    assert_eq!(build["version"], version);
    assert_eq!(build["os"], "macos");
}
