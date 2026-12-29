use rete_proto::files::{CHUNK, FileError, FileMsg, WINDOW, reset};

use super::transfer_fixture::{Scratch, Transfer, within};

#[tokio::test]
async fn failure_wins_over_full_queue_with_open_stream_or_clean_finish() {
    for finish in [false, true] {
        let scratch = Scratch::new();
        let path = scratch.0.join("full.bin");
        let capacity = (WINDOW as usize).div_ceil(CHUNK) + 4;
        let payload = vec![7u8; capacity + 2];
        std::fs::write(&path, &payload).unwrap();
        let mut transfer = Transfer::new(None).await;
        let offer = transfer.offer(&[path]).await;
        let item = &offer.items()[0];
        let mut file = offer.open(item.path.clone(), item.size, item.mtime);
        let mut buf = [0; 1];
        let (first, (fetch, stream)) = tokio::join!(within(file.read(&mut buf)), async {
            let (fetch, mut stream) = transfer.next_fetch().await;
            let frames: Vec<_> = payload.chunks(1).collect();
            transfer.frames(fetch, &mut stream, &frames).await;
            if finish {
                stream.finish().unwrap();
            }
            (fetch, stream)
        });
        assert_eq!(first, Ok(1));
        within(async {
            while !file.queue_full() {
                tokio::task::yield_now().await;
            }
        })
        .await;
        transfer.taker.handle(FileMsg::Failed {
            fetch,
            error: FileError::Denied,
        });
        assert_eq!(within(file.read(&mut buf)).await, Err(FileError::Denied));
        assert_eq!(file.position(), 1);
        transfer.expect_cancel(fetch).await;
        if !finish {
            assert_eq!(
                within(stream.stopped()).await.unwrap(),
                Some(reset::CANCELLED.into())
            );
        }
    }
}
