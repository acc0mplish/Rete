use super::tests::outbox;
use super::*;
use serde_json::json;

#[test]
fn legacy_offer_has_no_identifier() {
    let req: Request = serde_json::from_value(json!({
        "cmd": "offerFiles", "sid": 9, "items": []
    }))
    .unwrap();
    assert!(matches!(
        req.call,
        Call::OfferFiles { offer_id: None, .. }
    ));
}

#[test]
fn console_files_ask_the_console() {
    use rete_proto::files::FileKind;
    let (out, mut rx) = outbox(16, 1 << 20);
    let link = Arc::new(LocalLink {
        out,
        next: std::sync::atomic::AtomicU32::new(1),
        pending: Mutex::default(),
    });
    let item = |path: &[&str], kind, size| FileEntry {
        path: path.iter().map(|s| s.to_string()).collect(),
        kind,
        size,
        mtime: None,
        target: None,
    };
    let offer: Request = serde_json::from_value(json!({
        "cmd": "offerFiles", "sid": 9, "offerId": "offer-a", "items": []
    }))
    .unwrap();
    let Call::OfferFiles { sid, offer_id, .. } = offer.call else {
        panic!()
    };
    let files = Arc::new(ConsoleFiles {
        sid,
        offer_id,
        link: link.clone(),
        items: vec![item(&["d"], FileKind::Dir, 0)],
        known: Mutex::default(),
    });
    let f = files.clone();
    let worker = std::thread::spawn(move || {
        let listed = f.read_dir(&["d".to_string()]).unwrap();
        assert_eq!(listed[0].name(), "x.txt");
        let (mut r, e) = f.open(&["d".into(), "x.txt".into()], 1).unwrap();
        assert_eq!(e.size, 5);
        let mut out = Vec::new();
        std::io::Read::read_to_end(&mut r, &mut out).unwrap();
        out
    });
    let next = |rx: &mut mpsc::Receiver<Queued>| -> Value {
        let q = rx.blocking_recv().unwrap();
        let WsMessage::Text(t) = q.message else {
            panic!()
        };
        serde_json::from_str(&t).unwrap()
    };
    let m = next(&mut rx);
    assert_eq!(m["sid"], 9);
    assert_eq!(m["offerId"], "offer-a");
    assert_eq!(m["type"], "fileList");
    assert_eq!(m["path"], json!(["d"]));
    let req: Request = serde_json::from_value(json!({
        "cmd": "fileListed", "req": m["req"],
        "entries": [{ "path": ["x.txt"], "kind": "file", "size": 5, "mtime": null }]
    }))
    .unwrap();
    let Call::FileListed {
        req: r, entries, ..
    } = req.call
    else {
        panic!()
    };
    link.reply(r, Reply::Listed(Ok(entries)));
    let m = next(&mut rx);
    assert_eq!(m["sid"], 9);
    assert_eq!(m["offerId"], "offer-a");
    assert_eq!(
        (m["type"].as_str(), m["offset"].as_u64(), m["len"].as_u64()),
        (Some("fileRead"), Some(1), Some(4))
    );
    link.reply(
        m["req"].as_u64().unwrap() as u32,
        Reply::Data(Ok(Bytes::from_static(b"ello"))),
    );
    assert_eq!(worker.join().unwrap(), b"ello");
}
