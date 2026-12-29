use std::fs;

use rete_proto::files::{FileError, wire_size};

use super::transfer_fixture::{Scratch, Transfer, read_all};

#[tokio::test]
async fn configured_relay_selection_limit_counts_plaintext_across_roots() {
    // Inject the server default at the link boundary. This loopback pair has no relay broker.
    const LIMIT: u64 = 50 << 20;
    let scratch = Scratch::new();
    let bulk = scratch.0.join("bulk");
    let small = scratch.0.join("small");
    let payload = b"boundary";
    fs::write(&small, payload).unwrap();

    for total in [LIMIT - 1, LIMIT, LIMIT + 1] {
        fs::File::create(&bulk)
            .unwrap()
            .set_len(total - payload.len() as u64)
            .unwrap();
        let mut transfer = Transfer::new(Some(LIMIT)).await;
        let offer = transfer.offer(&[bulk.clone(), small.clone()]).await;
        let _pump = transfer.pump();
        let item = offer.items().iter().find(|e| e.name() == "small").unwrap();
        let got = read_all(&mut offer.open(item.path.clone(), item.size, item.mtime)).await;
        if total <= LIMIT {
            assert_eq!(got.unwrap(), payload);
        } else {
            assert_eq!(got, Err(FileError::TooLarge));
        }
    }
    // Broker accounting includes framing overhead and applies per stream.
    assert!(wire_size(LIMIT) > LIMIT);
}

#[cfg(unix)]
#[tokio::test]
async fn sender_checks_source_read_permission_at_fetch_time() {
    use std::os::unix::fs::PermissionsExt;

    // Root can open mode-000 files.
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let scratch = Scratch::new();
    let path = scratch.0.join("mode");
    fs::write(&path, b"original").unwrap();
    let mut transfer = Transfer::new(None).await;
    let offer = transfer.offer(std::slice::from_ref(&path)).await;
    let _pump = transfer.pump();
    let item = &offer.items()[0];

    fs::set_permissions(&path, fs::Permissions::from_mode(0o000)).unwrap();
    let mut denied = offer.open(item.path.clone(), item.size, item.mtime);
    assert_eq!(read_all(&mut denied).await, Err(FileError::Denied));
    assert_eq!(denied.position(), 0);

    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    let mut allowed = offer.open(item.path.clone(), item.size, item.mtime);
    assert_eq!(read_all(&mut allowed).await.unwrap(), b"original");
}
