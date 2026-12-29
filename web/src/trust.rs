//! 没有设置 `RETE_SERVER_FP` 时，第一次连上中转服务器时记下它的证书指纹（见 `rete_link::net` 的模块说明），
//! 存在一个文件里（`RETE_SERVER_TRUST`，Docker 镜像里是 `/data/server-trust.txt`）：重启之后也只认这个指纹，
//! 服务器的证书变了就拒绝连接。服务器确实换了证书时删掉这个文件（或者设置 `RETE_SERVER_FP`）。
//!
//! 文件只有一行：`服务器地址 指纹`。换了服务器地址就重新记。

use std::path::PathBuf;

use anyhow::{Context, ensure};
use rete_link::LinkConfig;
use rete_link::net::{
    MemoryTrust, Trust, TrustStore, format_fingerprint, parse_fingerprint, valid_stored_relay_address,
};
use serde::Serialize;
use tracing::{info, warn};

pub struct FileTrust {
    path: PathBuf,
    mem: MemoryTrust,
}

impl FileTrust {
    pub fn new(path: PathBuf) -> Self {
        Self { path, mem: MemoryTrust::default() }
    }

    fn read_checked(&self, server: &str) -> anyhow::Result<Option<[u8; 32]>> {
        let text = match std::fs::read_to_string(&self.path) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                // A dangling symlink is an unreadable record.
                match std::fs::symlink_metadata(&self.path) {
                    Err(probe) if probe.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                    Err(probe) => Err(probe),
                    Ok(_) => Err(err),
                }
            }
            result => result,
        }
        .with_context(|| format!("can't read relay trust record at {}", self.path.display()))?;
        let record = text.trim();
        ensure!(record.lines().count() <= 1, "multiline relay trust record");
        let mut fields = record.split_whitespace();
        let saved = fields.next().context("missing server in relay trust record")?;
        ensure!(valid_stored_relay_address(saved), "invalid server in relay trust record");
        let fp = fields.next().context("missing fingerprint in relay trust record")?;
        ensure!(fields.next().is_none(), "extra fields in relay trust record");
        let fp = parse_fingerprint(fp)?.context("missing fingerprint in relay trust record")?;
        Ok((saved == server).then_some(fp))
    }

    fn remembered(&self, server: &str) -> bool {
        self.mem.load(server).is_some() || self.read_checked(server).ok().flatten().is_some()
    }
}

#[derive(Serialize)]
pub struct RelayPinStatus {
    source: &'static str,
    status: &'static str,
}

pub fn relay_status(link: &LinkConfig, file: Option<&FileTrust>) -> RelayPinStatus {
    match &link.trust {
        Trust::Pinned(_) => RelayPinStatus {
            source: "configured_fingerprint",
            status: "configured",
        },
        Trust::FirstUse(store) => {
            // FileTrust::load_checked seeds the verifier's memory. A status read must not.
            let remembered = match file {
                Some(file) => file.remembered(&link.server),
                None => store.load(&link.server).is_some(),
            };
            let status = if remembered { "previously_stored" } else { "not_observed" };
            RelayPinStatus {
                source: "trust_on_first_use",
                status,
            }
        }
    }
}

impl TrustStore for FileTrust {
    fn load(&self, server: &str) -> Option<[u8; 32]> {
        self.load_checked(server).ok().flatten()
    }

    fn load_checked(&self, server: &str) -> anyhow::Result<Option<[u8; 32]>> {
        if let Some(fp) = self.mem.load(server) {
            return Ok(Some(fp));
        }
        let fp = self.read_checked(server)?;
        if let Some(fp) = fp {
            self.mem.save(server, fp);
        }
        Ok(fp)
    }

    fn save(&self, server: &str, fp: [u8; 32]) {
        self.mem.save(server, fp);
        let line = format!("{server} {}\n", format_fingerprint(&fp));
        let written = self
            .path
            .parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|()| std::fs::write(&self.path, line));
        match written {
            Ok(()) => info!(
                "remembered the relay server's certificate fingerprint in {}",
                self.path.display()
            ),
            Err(e) => warn!(
                "can't save the relay server's certificate fingerprint to {} ({e}); it's only remembered until restart",
                self.path.display()
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_path() -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir()
            .join(format!("rete-web-trust-{}-{nanos}", std::process::id()))
            .join("server-trust.txt")
    }

    #[test]
    fn remembers_per_server_across_restarts() {
        let path = test_path();
        let a = FileTrust::new(path.clone());
        assert_eq!(a.load_checked("relay:4433").unwrap(), None);
        a.save("relay:4433", [7; 32]);
        // 重新启动：从文件里读
        let b = std::sync::Arc::new(FileTrust::new(path.clone()));
        let link = LinkConfig::new("relay:4433", "", "", "")
            .unwrap()
            .with_store(b.clone());
        assert_eq!(relay_status(&link, Some(&b)).status, "previously_stored");
        assert_eq!(b.mem.load("relay:4433"), None);
        assert!(!b.remembered("other:4433"));
        assert_eq!(b.load_checked("other:4433").unwrap(), None);
        assert_eq!(b.load_checked("relay:4433").unwrap(), Some([7; 32]));
        std::fs::write(&path, b"relay:4433 invalid").unwrap();
        assert_eq!(b.load_checked("relay:4433").unwrap(), Some([7; 32]));
        assert!(FileTrust::new(path.clone()).load_checked("relay:4433").is_err());
        assert_eq!(std::fs::read(&path).unwrap().as_slice(), b"relay:4433 invalid");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn rejects_malformed_or_unreadable_records() {
        let path = test_path();
        std::fs::create_dir_all(&path).unwrap();
        let trust = FileTrust::new(path.clone());
        assert!(trust.load_checked("relay:4433").is_err());
        std::fs::remove_dir(&path).unwrap();

        let fp = format_fingerprint(&[7; 32]);
        for server in ["중계.example:1", "[fe80::1%en0]:65535"] {
            std::fs::write(&path, format!("{server} {fp}")).unwrap();
            assert_eq!(trust.load_checked("relay:4433").unwrap(), None);
        }
        let reject = |record: &[u8]| {
            std::fs::write(&path, record).unwrap();
            assert!(trust.load_checked("relay:4433").is_err());
            assert_eq!(trust.mem.load("relay:4433"), None);
            assert_eq!(std::fs::read(&path).unwrap(), record);
        };
        for record in [&b""[..], b"relay:4433", b"other:4433 invalid", b"\xff"] {
            reject(record);
        }
        for bad in ["extra relay:4433", "relay:4433\n", "broken", "a:0", "a/b:1", "[bad]:1"] {
            reject(format!("{bad} {fp}").as_bytes());
        }
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
