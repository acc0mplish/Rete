use std::fs;

use rete_proto::files::{FileError, FileKind, WINDOW};

use super::transfer_fixture::{Scratch, Transfer, read_all, within};

#[tokio::test]
async fn recursive_folder_and_separate_file_match_source_bytes() {
    let scratch = Scratch::new();
    let folder = scratch.0.join("folder");
    fs::create_dir_all(folder.join("nested/empty")).unwrap();
    let data: Vec<_> = (0..WINDOW + 17).map(|i| (i % 251) as u8).collect();
    fs::write(folder.join("nested/data"), &data).unwrap();
    let note = scratch.0.join("note");
    fs::write(&note, b"second item").unwrap();

    let mut transfer = Transfer::new(None).await;
    let offer = transfer.offer(&[folder, note]).await;
    let _pump = transfer.pump();
    assert_eq!(offer.items().len(), 2);
    let root = &offer.items()[0];
    assert_eq!(root.kind, FileKind::Dir);
    let entries = within(offer.list(&root.path, true)).await.unwrap();
    assert_eq!(entries.len(), 3);
    assert!(
        entries
            .iter()
            .any(|e| e.kind == FileKind::Dir && e.name() == "empty")
    );
    let file = entries.iter().find(|e| e.kind == FileKind::File).unwrap();
    let path = [root.path.as_slice(), file.path.as_slice()].concat();
    let note = &offer.items()[1];
    let mut folder_file = offer.open(path, file.size, file.mtime);
    let mut note_file = offer.open(note.path.clone(), note.size, note.mtime);
    let (folder_bytes, note_bytes) =
        tokio::join!(read_all(&mut folder_file), read_all(&mut note_file));
    assert!(folder_bytes.unwrap() == data);
    assert_eq!(note_bytes.unwrap(), b"second item");
}

#[tokio::test]
async fn full_length_prefix_with_extra_frame_never_completes() {
    let mut transfer = Transfer::new(None).await;
    let mut file = transfer.synthetic_file(6);
    let (result, ()) = tokio::join!(read_all(&mut file), async {
        let (fetch, mut stream) = transfer.next_fetch().await;
        transfer
            .frames(fetch, &mut stream, &[b"prefix", b"extra"])
            .await;
        stream.finish().unwrap();
    });
    assert_eq!(result, Err(FileError::Io));
    assert_eq!(file.position(), 0);
}
