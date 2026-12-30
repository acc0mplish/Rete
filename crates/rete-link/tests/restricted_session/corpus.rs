use crate::{ORDER, Picture};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};

const INDEX: &str = "index.json";
const MAX_INDEX: u64 = 4096;
const MAX_PICTURE: u64 = 30_000;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Index {
    schema_version: u8,
    frames: Vec<Frame>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Frame {
    generation: u8,
    side: u16,
    sha256: String,
    bytes: u64,
}

pub(crate) struct Corpus {
    pub(crate) sha256: String,
    pub(crate) pictures: [[Picture; 2]; 4],
}

pub(crate) fn load(uid: u32) -> Corpus {
    let path = PathBuf::from(
        std::env::var_os("RETE_SESSION_CORPUS").expect("corpus directory required"),
    );
    let sha256 = std::env::var("RETE_SESSION_CORPUS_SHA256").expect("corpus digest required");
    assert!(valid_digest(&sha256), "invalid corpus digest");
    let directory = open_directory(&path, uid);
    let directory_path = fd_path(&directory);

    let expected: BTreeSet<OsString> = std::iter::once(OsString::from(INDEX))
        .chain(ORDER.into_iter().flatten().map(|(g, side)| frame_name(g, side).into()))
        .collect();
    check_entries(&directory_path, &expected);

    let index_bytes = read_private(&directory_path.join(INDEX), uid, 1, MAX_INDEX);
    assert!(digest(&index_bytes) == sha256, "corpus index digest mismatch");
    let index: Index = serde_json::from_slice(&index_bytes)
        .ok()
        .expect("invalid corpus index");
    assert!(
        index.schema_version == 1 && index.frames.len() == expected.len() - 1,
        "invalid corpus schema or frame count"
    );

    let mut frames = index.frames.into_iter();
    let pictures = ORDER.map(|pair| {
        pair.map(|(generation, side)| {
            let frame = frames.next().expect("missing corpus frame");
            assert!(
                (frame.generation, frame.side) == (generation, side),
                "invalid corpus frame order"
            );
            assert!(
                (1..=MAX_PICTURE).contains(&frame.bytes) && valid_digest(&frame.sha256),
                "invalid corpus frame metadata"
            );
            let picture_path = directory_path.join(frame_name(generation, side));
            let bytes = read_private(&picture_path, uid, frame.bytes, frame.bytes);
            assert!(digest(&bytes) == frame.sha256, "corpus frame digest mismatch");
            Picture { side, bytes }
        })
    });
    check_entries(&directory_path, &expected);
    check_directory(&directory, uid);
    Corpus { sha256, pictures }
}

fn frame_name(generation: u8, side: u16) -> String {
    format!("g{generation}-{side}.h264")
}

fn valid_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn fd_path(file: &File) -> PathBuf {
    PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()))
}

fn open_directory(path: &Path, uid: u32) -> File {
    assert!(path.is_absolute(), "corpus directory must be absolute");
    let canonical = path.canonicalize().expect("cannot resolve corpus directory");
    assert!(canonical.as_os_str() == path.as_os_str(), "corpus path must be canonical");

    let mut options = OpenOptions::new();
    options.read(true).custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW);
    let mut directory = options.open("/").expect("cannot open filesystem root");
    for part in path.components().skip(1) {
        let Component::Normal(name) = part else {
            panic!("invalid corpus directory component");
        };
        directory = options
            .open(fd_path(&directory).join(name))
            .expect("cannot open corpus directory component");
    }
    check_directory(&directory, uid);
    directory
}

fn check_directory(directory: &File, uid: u32) {
    let meta = directory.metadata().expect("cannot stat corpus directory");
    assert!(
        meta.is_dir() && meta.uid() == uid && meta.mode() & 0o7777 == 0o700 && meta.nlink() == 2,
        "corpus directory must be private and contain only files"
    );
}

fn check_entries(directory: &Path, expected: &BTreeSet<OsString>) {
    let mut count = 0;
    for entry in fs::read_dir(directory).expect("cannot enumerate corpus") {
        let name = entry.expect("cannot read corpus directory entry").file_name();
        assert!(expected.contains(&name), "unexpected corpus entry");
        count += 1;
    }
    assert!(count == expected.len(), "incomplete corpus");
}

fn read_private(path: &Path, uid: u32, min: u64, max: u64) -> Vec<u8> {
    let entry = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_PATH | libc::O_NOFOLLOW)
        .open(path)
        .expect("cannot inspect corpus file");
    let check = |file: &File| {
        let meta = file.metadata().expect("cannot stat corpus file");
        assert!(
            meta.is_file() && meta.uid() == uid && meta.mode() & 0o7777 == 0o600 && meta.nlink() == 1,
            "invalid corpus file type, owner, mode or link count"
        );
        assert!((min..=max).contains(&meta.len()), "invalid corpus file size");
        meta.len()
    };
    let len = check(&entry);
    let file = File::open(fd_path(&entry)).expect("cannot open verified corpus file");
    let mut bytes = Vec::with_capacity(len as usize);
    (&file)
        .take(max + 1)
        .read_to_end(&mut bytes)
        .expect("cannot read corpus file");
    assert!(bytes.len() as u64 == len && check(&file) == len, "corpus file changed");
    bytes
}
