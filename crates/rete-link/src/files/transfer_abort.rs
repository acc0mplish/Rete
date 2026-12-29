use std::time::Duration;

use rete_proto::files::{FileError, reset};

use super::transfer_fixture::{Transfer, within};

#[tokio::test]
async fn last_frame_waits_for_finish_and_is_withheld_on_source_reset() {
    let mut transfer = Transfer::new(None).await;
    let mut file = transfer.synthetic_file(6);
    let mut buf = [0; 6];
    let (first, (fetch, mut stream)) = tokio::join!(within(file.read(&mut buf)), async {
        let (fetch, mut stream) = transfer.next_fetch().await;
        transfer.frames(fetch, &mut stream, &[b"abc", b"def"]).await;
        (fetch, stream)
    });
    assert_eq!(first.unwrap(), 3);
    assert_eq!(&buf[..3], b"abc");
    assert!(
        tokio::time::timeout(Duration::from_millis(150), file.read(&mut buf))
            .await
            .is_err()
    );
    assert_eq!(file.position(), 3);
    stream.reset(reset::SOURCE.into()).unwrap();
    assert_eq!(within(file.read(&mut buf)).await, Err(FileError::Io));
    assert_eq!(file.position(), 3);
    transfer.expect_cancel(fetch).await;
}

#[tokio::test]
async fn pausing_discards_buffered_bytes_even_after_resume() {
    let mut transfer = Transfer::new(None).await;
    let mut file = transfer.synthetic_file(8);
    let mut buf = [0; 1];
    let (first, (_fetch, _stream)) = tokio::join!(within(file.read(&mut buf)), async {
        let (fetch, mut stream) = transfer.next_fetch().await;
        transfer.frames(fetch, &mut stream, &[b"abc"]).await;
        (fetch, stream)
    });
    assert_eq!(first.unwrap(), 1);
    transfer.taker.set_paused(true);
    transfer.taker.set_paused(false);
    assert_eq!(within(file.read(&mut buf)).await, Err(FileError::Closed));
    assert_eq!(file.position(), 1);
}

#[tokio::test]
async fn failed_wakes_reader_even_when_stream_is_held_open() {
    let mut transfer = Transfer::new(None).await;
    let mut file = transfer.synthetic_file(6);
    let mut buf = [0; 3];
    let (first, (fetch, stream)) = tokio::join!(within(file.read(&mut buf)), async {
        let (fetch, mut stream) = transfer.next_fetch().await;
        transfer.frames(fetch, &mut stream, &[b"abc"]).await;
        (fetch, stream)
    });
    assert_eq!(first, Ok(3));
    let (result, ()) = tokio::join!(biased; within(file.read(&mut buf)), async {
        transfer.taker.handle(rete_proto::files::FileMsg::Failed { fetch, error: FileError::Denied });
    });
    assert_eq!(result, Err(FileError::Denied));
    transfer.expect_cancel(fetch).await;
    assert_eq!(
        within(stream.stopped()).await.unwrap(),
        Some(reset::CANCELLED.into())
    );
}

#[tokio::test]
async fn failed_after_clean_finish_withholds_buffered_final_bytes() {
    let mut transfer = Transfer::new(None).await;
    let mut file = transfer.synthetic_file(6);
    let mut buf = [0; 3];
    let (first, fetch) = tokio::join!(within(file.read(&mut buf)), async {
        let (fetch, mut stream) = transfer.next_fetch().await;
        transfer.frames(fetch, &mut stream, &[b"abcdef"]).await;
        stream.finish().unwrap();
        fetch
    });
    assert_eq!(first, Ok(3));
    transfer.taker.handle(rete_proto::files::FileMsg::Failed {
        fetch,
        error: FileError::Denied,
    });
    assert_eq!(within(file.read(&mut buf)).await, Err(FileError::Denied));
    assert_eq!(file.position(), 3);
    assert_eq!(&buf, b"abc");
    transfer.expect_cancel(fetch).await;
}
