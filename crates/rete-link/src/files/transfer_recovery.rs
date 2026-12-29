use rete_proto::files::reset;

use super::transfer_fixture::{Transfer, read_all, within};

#[tokio::test]
async fn drop_stops_idle_stream_and_frees_receiver_for_new_fetch() {
    let mut transfer = Transfer::new(None).await;
    for _ in 0..super::MAX_FETCHES + 1 {
        let mut file = transfer.synthetic_file(6);
        let mut buf = [0; 3];
        let (first, (fetch, stream)) = tokio::join!(within(file.read(&mut buf)), async {
            let (fetch, mut stream) = transfer.next_fetch().await;
            transfer.frames(fetch, &mut stream, &[b"abc"]).await;
            (fetch, stream)
        });
        assert_eq!(first.unwrap(), 3);
        assert_eq!(&buf, b"abc");
        drop(file);
        transfer.expect_cancel(fetch).await;
        assert_eq!(
            within(stream.stopped()).await.unwrap(),
            Some(reset::CANCELLED.into())
        );
    }
    let mut file = transfer.synthetic_file(6);
    let (result, ()) = tokio::join!(read_all(&mut file), async {
        let (fetch, mut stream) = transfer.next_fetch().await;
        transfer.frames(fetch, &mut stream, &[b"abcdef"]).await;
        stream.finish().unwrap();
    });
    assert_eq!(result.unwrap(), b"abcdef");
}
