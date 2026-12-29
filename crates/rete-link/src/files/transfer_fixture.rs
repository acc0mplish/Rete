use std::future::Future;
use std::path::PathBuf;

use rete_proto::files::{FileEntry, FileError, FileKind, FileMsg};
use rete_proto::{SessionLane, framing::PREFIX};
use tokio::sync::mpsc;

use super::{Files, Paths, Peer, RemoteFile, RemoteOffer};
use crate::lanes::{Router, open_lane};
use crate::secure::FileKeys;
use crate::tasks::OwnedTask;

const SID: u64 = 42;

pub(super) async fn within<T>(future: impl Future<Output = T>) -> T {
    tokio::time::timeout(std::time::Duration::from_secs(30), future)
        .await
        .expect("file transfer timed out")
}

struct Mailbox(mpsc::UnboundedSender<FileMsg>);

impl Peer for Mailbox {
    fn send(&self, msg: FileMsg) -> bool {
        self.0.send(msg).is_ok()
    }
}

pub(super) struct Transfer {
    giver: Files,
    pub(super) taker: Files,
    from_giver: mpsc::UnboundedReceiver<FileMsg>,
    from_taker: mpsc::UnboundedReceiver<FileMsg>,
    conn: quinn::Connection,
    tasks: Vec<OwnedTask<()>>,
}

impl Transfer {
    pub(super) async fn new(limit: Option<u64>) -> Self {
        let (a, b) = crate::tests::quic_pair().await;
        let (ra, ta) = Router::start(&a);
        let (rb, tb) = Router::start(&b);
        let (inbox_a, reg_a) = ra.register(SID);
        let (inbox_b, reg_b) = rb.register(SID);
        let (keys_a, keys_b) = FileKeys::test_pair();
        let (to_b, from_giver) = mpsc::unbounded_channel();
        let (to_a, from_taker) = mpsc::unbounded_channel();
        let (giver, ga) = Files::start(
            SID,
            Paths::new(a.clone()),
            keys_a,
            limit,
            Mailbox(to_b),
            inbox_a.files,
        );
        let (taker, gb) = Files::start(
            SID,
            Paths::new(b),
            keys_b,
            limit,
            Mailbox(to_a),
            inbox_b.files,
        );
        let keep = tokio::spawn(async move {
            let _registered = (reg_a, reg_b, ta, tb);
            std::future::pending::<()>().await
        });
        Self {
            giver,
            taker,
            from_giver,
            from_taker,
            conn: a,
            tasks: vec![ga, gb, OwnedTask(keep)],
        }
    }

    pub(super) async fn offer(&mut self, paths: &[PathBuf]) -> RemoteOffer {
        self.giver
            .offer(std::sync::Arc::new(super::LocalFs::new(paths)))
            .unwrap();
        self.taker
            .handle(within(self.from_giver.recv()).await.unwrap())
            .unwrap()
    }

    pub(super) fn pump(self) -> Vec<OwnedTask<()>> {
        let Self {
            giver,
            taker,
            mut from_giver,
            mut from_taker,
            mut tasks,
            ..
        } = self;
        let a = tokio::spawn(async move {
            while let Some(msg) = from_giver.recv().await {
                taker.handle(msg);
            }
        });
        let b = tokio::spawn(async move {
            while let Some(msg) = from_taker.recv().await {
                giver.handle(msg);
            }
        });
        tasks.extend([OwnedTask(a), OwnedTask(b)]);
        tasks
    }

    pub(super) fn synthetic_file(&self, size: u64) -> RemoteFile {
        let path = vec!["synthetic".into()];
        let offer = self
            .taker
            .handle(FileMsg::Offer {
                clip: 1,
                items: vec![FileEntry {
                    path: path.clone(),
                    kind: FileKind::File,
                    size,
                    mtime: None,
                    target: None,
                }],
                png: false,
            })
            .unwrap();
        offer.open(path, size, None)
    }

    pub(super) async fn next_fetch(&mut self) -> (u32, quinn::SendStream) {
        let Some(FileMsg::Fetch { fetch, .. }) = within(self.from_taker.recv()).await else {
            panic!("expected fetch");
        };
        let mut stream = within(open_lane(&self.conn, SID, SessionLane::File))
            .await
            .unwrap();
        stream.write_all(&fetch.to_le_bytes()).await.unwrap();
        (fetch, stream)
    }

    pub(super) async fn frames(
        &self,
        fetch: u32,
        stream: &mut quinn::SendStream,
        frames: &[&[u8]],
    ) {
        let mut sealer = self.giver.0.keys.sealer(fetch);
        for data in frames {
            let mut frame = vec![0; PREFIX];
            frame.extend_from_slice(data);
            sealer.seal_frame(&mut frame).unwrap();
            within(stream.write_all(&frame)).await.unwrap();
        }
    }

    pub(super) async fn expect_cancel(&mut self, id: u32) {
        assert!(matches!(
            within(self.from_taker.recv()).await,
            Some(FileMsg::Cancel { fetch }) if fetch == id
        ));
    }
}

pub(super) async fn read_all(file: &mut RemoteFile) -> Result<Vec<u8>, FileError> {
    within(async {
        let mut data = Vec::new();
        let mut buf = vec![0; rete_proto::files::CHUNK];
        loop {
            let n = file.read(&mut buf).await?;
            if n == 0 {
                return Ok(data);
            }
            data.extend_from_slice(&buf[..n]);
        }
    })
    .await
}

pub(super) struct Scratch(pub(super) PathBuf);

impl Scratch {
    pub(super) fn new() -> Self {
        let path =
            std::env::temp_dir().join(format!("rete-transfer-{:032x}", rand::random::<u128>()));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&path).unwrap();
        Self(path)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
