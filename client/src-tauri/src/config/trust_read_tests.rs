use super::*;
use std::fs;

const SERVER: &str = "relay.example.com:4433";
const OTHER: &str = "other.example.com:4433";
const REMEMBERED: [u8; 32] = [0xab; 32];
const IN_MEMORY: [u8; 32] = [0xcd; 32];

struct Fixture {
    root: PathBuf,
    file: PathBuf,
    previous_path: Option<PathBuf>,
}

impl Fixture {
    fn new() -> Self {
        let root =
            std::env::temp_dir().join(format!("rete-trust-read-{:016x}", rand::random::<u64>()));
        fs::create_dir(&root).unwrap();
        let file = root.join(FILE_NAME);
        let previous_path = TEST_PATH.with(|path| path.replace(Some(file.clone())));
        Self {
            root,
            file,
            previous_path,
        }
    }

    fn write(&self, contents: impl AsRef<[u8]>) {
        fs::write(&self.file, contents).unwrap();
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        TEST_PATH.with(|path| path.replace(self.previous_path.take()));
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn remembered(server: &str) -> String {
    format!(
        "[server_trust]\nserver = \"{server}\"\nfp = \"{}\"\n",
        format_fingerprint(&REMEMBERED)
    )
}

fn malformed_sections() -> [String; 10] {
    [
        "server_trust = false\n".into(),
        "[[server_trust]]\n".into(),
        "[server_trust]\n".into(),
        "[server_trust]\nserver = 42\n".into(),
        "[server_trust]\nserver = \" \"\n".into(),
        format!("[server_trust]\nserver = \"{SERVER}\"\n"),
        format!("[server_trust]\nserver = \"{SERVER}\"\nfp = 42\n"),
        format!("[server_trust]\nserver = \"{SERVER}\"\nfp = \"\"\n"),
        format!("[server_trust]\nserver = \"{SERVER}\"\nfp = \"  \"\n"),
        format!("[server_trust]\nserver = \"{SERVER}\"\nfp = \"invalid\"\n"),
    ]
}

#[test]
fn checked_read_distinguishes_remembered_trust_from_absence() {
    let fixture = Fixture::new();
    let store = FileTrust::default();
    assert_eq!(store.load_checked(SERVER).unwrap(), None);

    fixture.write("server_fp = \"\"\n");
    assert_eq!(store.load_checked(SERVER).unwrap(), None);

    fixture.write(remembered(OTHER));
    assert_eq!(store.load_checked(SERVER).unwrap(), None);
    assert_eq!(store.load_checked(OTHER).unwrap(), Some(REMEMBERED));

    fixture.write(remembered(SERVER));
    assert_eq!(store.load_checked(SERVER).unwrap(), Some(REMEMBERED));
    assert_eq!(store.load(SERVER), Some(REMEMBERED));
}

#[test]
fn checked_read_uses_memory_for_absence_and_refreshes_from_disk() {
    let fixture = Fixture::new();
    let store = FileTrust(MemoryTrust::with(SERVER, Some(IN_MEMORY)));
    assert_eq!(store.load_checked(SERVER).unwrap(), Some(IN_MEMORY));
    fixture.write("server_fp = \"\"\n");
    assert_eq!(store.load_checked(SERVER).unwrap(), Some(IN_MEMORY));
    fixture.write(remembered(OTHER));
    assert_eq!(store.load_checked(SERVER).unwrap(), Some(IN_MEMORY));

    fixture.write(remembered(SERVER));
    assert_eq!(store.load_checked(SERVER).unwrap(), Some(REMEMBERED));
    fs::remove_file(&fixture.file).unwrap();
    assert_eq!(store.load_checked(SERVER).unwrap(), Some(REMEMBERED));

    TEST_PATH.with(|path| path.replace(None));
    assert_eq!(store.load_checked(SERVER).unwrap(), Some(REMEMBERED));
}

#[test]
fn checked_read_rejects_malformed_config_even_with_memory() {
    let fixture = Fixture::new();
    let store = FileTrust(MemoryTrust::with(SERVER, Some(IN_MEMORY)));
    for text in malformed_sections()
        .into_iter()
        .chain(["[server_trust".into()])
    {
        fixture.write(&text);
        assert!(
            FileTrust::default().load_checked(SERVER).is_err(),
            "{text:?}"
        );
        assert!(store.load_checked(SERVER).is_err(), "{text:?}");
        assert_eq!(store.load(SERVER), Some(IN_MEMORY));
    }
}

#[test]
fn checked_read_validates_other_server_records_before_ignoring_them() {
    for other in [
        "other.example.com",
        "https://other.example.com:4433",
        "other.example.com/path:4433",
        "other.example.com?query:4433",
        "other.example.com#fragment:4433",
        "user@other.example.com:4433",
        "[bad]:4433",
    ] {
        assert!(checked_saved_trust(&remembered(other), SERVER).is_err(), "{other}");
    }
    let bad_fp = format!("[server_trust]\nserver = \"{OTHER}\"\nfp = \"invalid\"\n");
    assert!(checked_saved_trust(&bad_fp, SERVER).is_err());
    for other in [OTHER, "[2001:db8::1]:4433", "[fe80::1%en0]:4433", "중계.example:4433"] {
        let text = remembered(other);
        assert_eq!(checked_saved_trust(&text, SERVER).unwrap(), None);
        assert_eq!(checked_saved_trust(&text, other).unwrap(), Some(REMEMBERED));
    }
}

#[cfg(unix)]
#[test]
fn checked_read_rejects_dangling_config_symlink() {
    let fixture = Fixture::new();
    let store = FileTrust(MemoryTrust::with(SERVER, Some(IN_MEMORY)));

    assert_eq!(store.load_checked(SERVER).unwrap(), Some(IN_MEMORY));
    std::os::unix::fs::symlink(fixture.root.join("missing.toml"), &fixture.file).unwrap();
    assert!(FileTrust::default().load_checked(SERVER).is_err());
    assert!(store.load_checked(SERVER).is_err());
}

#[test]
fn checked_read_rejects_non_not_found_read_errors() {
    let fixture = Fixture::new();
    let store = FileTrust(MemoryTrust::with(SERVER, Some(IN_MEMORY)));

    // A directory cannot be read as a config file, even by a privileged runner.
    fs::create_dir(&fixture.file).unwrap();
    assert!(store.load_checked(SERVER).is_err());
    fs::remove_dir(&fixture.file).unwrap();

    fixture.write([0xffu8]);
    assert!(store.load_checked(SERVER).is_err());
}

#[test]
fn regeneration_keeps_malformed_trust_fail_closed() {
    let fixture = Fixture::new();
    let store = FileTrust::default();
    for text in malformed_sections() {
        let regenerated = regenerate(Some(&text)).unwrap().to_string();
        let doc: DocumentMut = regenerated.parse().unwrap();
        assert!(doc.contains_key("server_trust"), "{text:?}");
        fixture.write(regenerated);
        assert!(store.load_checked(SERVER).is_err(), "{text:?}");
    }
}

#[test]
fn explicit_pin_survives_store_attachment() {
    let link = LinkConfig::new(SERVER, &format_fingerprint(&REMEMBERED), "test", "test")
        .unwrap()
        .with_store(Arc::new(FileTrust::default()));
    assert!(matches!(link.trust, Trust::Pinned(fp) if fp == REMEMBERED));
}
