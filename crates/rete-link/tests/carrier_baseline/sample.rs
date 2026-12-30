use std::time::Instant;

use quinn::{RecvStream, SendStream};
use serde_json::{Value, json};

const SIZES: [usize; 2] = [16 * 1024, 256 * 1024];
const ACCEPTED: u8 = 0;
const STALE: u8 = 3;
const INVALID: u8 = 4;

fn frame(direction: u8, generation: u8, size: usize) -> Vec<u8> {
    let mut frame = vec![generation, direction];
    frame.extend_from_slice(&((size / 1024) as u16).to_be_bytes());
    frame.extend((4..size).map(|index| {
        (index * 31 + usize::from(direction) * 17 + usize::from(generation) * 13) as u8
    }));
    frame
}

pub(super) struct Request {
    index: usize,
    direction: u8,
    generation: u8,
    status: u8,
}

pub(super) fn requests(generation: u8) -> Vec<Request> {
    let mut requests = Vec::new();
    for index in 0..SIZES.len() {
        if generation == 2 {
            requests.push(Request { index, direction: 1, generation: 1, status: STALE });
        }
        requests.push(Request { index, direction: 1, generation, status: ACCEPTED });
    }
    if generation == 1 {
        requests.push(Request { index: 0, direction: 2, generation, status: INVALID });
    }
    requests
}

impl Request {
    pub(super) async fn serve(&self, recv: &mut RecvStream, send: &mut SendStream) {
        let size = SIZES[self.index];
        let mut command = [0];
        recv.read_exact(&mut command).await.expect("read sample index");
        assert_eq!(command, [self.index as u8]);
        let mut body = vec![0; size];
        recv.read_exact(&mut body).await.expect("read sample body");
        assert_eq!(body, frame(self.direction, self.generation, size));
        send.write_all(&[self.status]).await.expect("write sample status");
        if self.status == ACCEPTED {
            send.write_all(&frame(2, self.generation, size))
                .await
                .expect("write fixed input sample");
        }
    }

    pub(super) async fn measure(
        &self,
        send: &mut SendStream,
        recv: &mut RecvStream,
    ) -> Result<Value, &'static str> {
        let size = SIZES[self.index];
        let started = Instant::now();
        send.write_all(&[self.index as u8]).await.expect("write sample index");
        send.write_all(&frame(self.direction, self.generation, size))
            .await
            .expect("write sample body");
        let mut status = [0];
        recv.read_exact(&mut status).await.expect("read sample status");
        assert_eq!(status, [self.status]);
        match status[0] {
            STALE => Err("stale"),
            INVALID => Err("invalid"),
            ACCEPTED => {
                let mut body = vec![0; size];
                recv.read_exact(&mut body).await.expect("read input sample");
                let elapsed = ms(started);
                assert_eq!(body, frame(2, self.generation, size));
                Ok(json!({ "screenBytes": size, "inputBytes": size, "roundTripMs": elapsed }))
            }
            _ => unreachable!(),
        }
    }
}

pub(super) fn ms(started: Instant) -> f64 {
    started.elapsed().as_secs_f64() * 1000.0
}
