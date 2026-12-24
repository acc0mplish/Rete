//! 会话通道的收发，两端共用：[`write_lane`] 把排好队的帧加密后写进本端的一条通道（控制通道在直连通着时也从直连发一份，
//! 见 [`crate::paths`]），[`next_msg`] 从一条消息通道上取下一条消息，[`open_datagram`] 解开一个控制数据报。
//!
//! 各端自己的在别处：被控端的画面、声音写任务在 `host::write`，控制端的接收端在 [`crate::controller::HostReceiver`]；
//! 通道和数据报从哪里来在 [`crate::lanes`]，几条路上的帧怎么合并在 [`crate::merge`]。
//!
//! 每条通道一条 QUIC 流，有自己的流量控制和丢包重传：画面堵住不影响控制消息，1 MiB 的剪贴板也不挡输入
//! （整条连接的拥塞控制还是共用的）。声音和控制数据报走 QUIC 数据报：不重传，也不排在丢了的包、流里别的消息后面等，
//! 在 QUIC 包里排在所有流的前面。
use crate::merge::{Frame, Merge};
use crate::paths::Paths;
use airhand_proto::SessionLane;
use airhand_proto::capability::{SessionDecoded, SessionMessage};
use airhand_proto::datagram;
use airhand_proto::framing::{self, Decoded};
use airhand_proto::handshake::SEAL_OVERHEAD;
use airhand_proto::minicbor::Decode;
use airhand_proto::session::{ControllerMsg, HostMsg};
use anyhow::{Context, Result};
use bytes::Bytes;
use quinn::SendStream;
use std::future::Future;
use std::time::Duration;
use tokio::sync::mpsc;
use tracing::debug;

use crate::secure::{Opener, Sealer};

/// 加密一帧（`u32 长度 | 明文`）。编码时多留了加密开销的位置，通常不用重新分配（[`framing::encode_with_spare`]、
/// `airhand_proto::media::frame`）；同一份数据发给几个会话时（例如 Android 的广播）这里拷贝一次，每个会话的密钥不一样
pub fn seal(frame: Bytes, sealer: &mut Sealer) -> Result<Bytes> {
    let mut v = Vec::from(frame);
    v.reserve(SEAL_OVERHEAD);
    sealer.seal_frame(&mut v)?;
    Ok(Bytes::from(v))
}

/// 写任务从哪里取下一帧（明文，已经带长度前缀）：消息通道是 `crate::queue` 的队列，大块通道也可以是普通的 `mpsc`
pub trait Frames: Send {
    /// 下一帧；`None` 表示发完了，正常结束这条流
    fn next(&mut self) -> impl Future<Output = Option<Bytes>> + Send;
}

impl Frames for mpsc::Receiver<Bytes> {
    async fn next(&mut self) -> Option<Bytes> {
        self.recv().await
    }
}

/// 十秒钟写不进去一帧算对方失联
pub(crate) const WRITE_TIMEOUT: Duration = Duration::from_secs(10);

/// 往中转上的一条流写一帧密文：写不进去是错误（会话结束）
pub(crate) async fn write_sealed(send: &mut SendStream, sealed: Bytes) -> Result<()> {
    tokio::time::timeout(WRITE_TIMEOUT, send.write_chunk(sealed))
        .await
        .context("session writer stalled")??;
    Ok(())
}

/// 把 `rx` 里排好队的帧（明文，已经带长度前缀）加密后依次写进本端的一条通道，`rx` 发完后正常结束这条流。
/// `mirror`：控制通道在直连通着时每一帧也从直连发一份（中转上照样是完整的一份，见 [`Paths::mirror`]）
pub async fn write_lane(
    mut send: SendStream,
    mut rx: impl Frames,
    mut sealer: Sealer,
    mirror: Option<Paths>,
) -> Result<()> {
    while let Some(bytes) = rx.next().await {
        let sealed = seal(bytes, &mut sealer)?;
        if let Some(p) = &mirror {
            p.mirror(&sealed);
        }
        write_sealed(&mut send, sealed).await?;
    }
    send.finish()?;
    Ok(())
}

/// 解开一个数据报（整个数据报：会话 ID、种类、密封单元）里的消息。解不开（被改过、重放的、另一条路上后到的那一份）、
/// 不认识（对方版本新增的）的都是 `None`：数据报本来就会丢
pub(crate) fn open_datagram<T: for<'b> Decode<'b, ()>>(opener: &mut Opener, d: &[u8]) -> Option<T> {
    if datagram::kind(d) != Some(datagram::CONTROL) {
        return None;
    }
    let body = d.get(datagram::HEADER..)?;
    let mut buf = [0; datagram::MAX - datagram::HEADER];
    let sealed = buf.get_mut(..body.len())?;
    sealed.copy_from_slice(body);
    match framing::decode(opener.open_in_place(sealed).ok()?) {
        Ok(Decoded::Msg(m)) => Some(m),
        _ => None,
    }
}

/// One message from a session lane: decode it, check the lane, and skip unknown
/// variants or discard known new variants with a malformed payload array. Returns
/// `None` when the lane ends. Shared by host and controller; safe in `select!`.
pub(crate) async fn next_msg<M>(merge: &mut Merge, lane: SessionLane) -> Result<Option<M>>
where
    M: SessionMessage + LaneOf,
{
    loop {
        let Some(Frame { data, .. }) = merge.next().await? else {
            return Ok(None);
        };
        match <M as SessionMessage>::decode_session(&data)? {
            SessionDecoded::Msg(m) => {
                anyhow::ensure!(m.lane() == lane, "a message on the wrong lane");
                return Ok(Some(m));
            }
            SessionDecoded::Unknown(variant) => {
                debug!(variant, "skipping a message from a newer peer")
            }
            SessionDecoded::Discarded(discarded) => {
                tracing::warn!(
                    variant = discarded.variant,
                    message = discarded.message,
                    audit_event = discarded.audit.as_str(),
                    "discarding a message with a malformed payload"
                );
            }
        }
    }
}

/// 消息走哪条通道（[`next_msg`] 检查用）
pub(crate) trait LaneOf {
    fn lane(&self) -> SessionLane;
}

impl LaneOf for HostMsg {
    fn lane(&self) -> SessionLane {
        HostMsg::lane(self)
    }
}

impl LaneOf for ControllerMsg {
    fn lane(&self) -> SessionLane {
        ControllerMsg::lane(self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use airhand_proto::session::ControllerDatagram;

    #[test]
    fn control_datagrams_are_bounded_authenticated_and_deduplicated() {
        let (mut sealer, mut opener) = crate::secure::test_lane(false);
        let msg = ControllerDatagram::Ack {
            seq: 8,
            arrived: 19,
            stream: 2,
        };
        let packet = sealer.seal_control(5, &msg).unwrap();
        assert_eq!(datagram::session(&packet), Some(5));
        for n in 0..packet.len() {
            assert!(open_datagram::<ControllerDatagram>(&mut opener, &packet[..n]).is_none());
        }
        let mut tampered = packet.clone();
        tampered[datagram::HEADER] ^= 1;
        assert!(open_datagram::<ControllerDatagram>(&mut opener, &tampered).is_none());
        tampered.resize(datagram::MAX + 1, 0);
        assert!(open_datagram::<ControllerDatagram>(&mut opener, &tampered).is_none());
        assert!(matches!(
            open_datagram(&mut opener, &packet),
            Some(ControllerDatagram::Ack {
                seq: 8,
                arrived: 19,
                stream: 2
            })
        ));
        assert!(open_datagram::<ControllerDatagram>(&mut opener, &packet).is_none());
    }

    fn malformed_new_variant(variant: u16) -> Vec<u8> {
        let mut out = Vec::new();
        let mut e = airhand_proto::minicbor::Encoder::new(&mut out);
        e.array(2).unwrap().u16(variant).unwrap().array(1).unwrap();
        out.extend_from_slice(&[0x80]);
        out
    }

    fn sealed_frame(sealer: &mut crate::secure::Sealer, payload: &[u8]) -> Vec<u8> {
        let mut frame = framing::frame(payload);
        sealer.seal_frame(&mut frame).unwrap();
        frame
    }

    #[tokio::test]
    async fn malformed_approval_messages_do_not_kill_the_session() {
        use crate::lanes::LaneStream;
        use crate::lanes::Via;
        use crate::secure::test_lane;

        // Controller -> host direction: malformed ApprovalNotice between two valid messages.
        let (mut sealer, opener) = test_lane(true);
        let (frames_tx, frames) = mpsc::unbounded_channel();
        let mut merge = Merge::new(SessionLane::Control, opener, frames);
        let (client, server) = crate::tests::quic_pair().await;
        let mut send = client.open_uni().await.unwrap();
        for payload in [
            framing::to_vec(&ControllerMsg::SelectDisplay { index: 1 }),
            malformed_new_variant(29),
            framing::to_vec(&ControllerMsg::SelectDisplay { index: 2 }),
        ] {
            send.write_all(&sealed_frame(&mut sealer, &payload))
                .await
                .unwrap();
        }
        frames_tx
            .send(LaneStream {
                recv: server.accept_uni().await.unwrap(),
                via: Via::Relay,
            })
            .ok();
        assert!(matches!(
            next_msg::<ControllerMsg>(&mut merge, SessionLane::Control)
                .await
                .unwrap()
                .unwrap(),
            ControllerMsg::SelectDisplay { index: 1 }
        ));
        assert!(matches!(
            next_msg::<ControllerMsg>(&mut merge, SessionLane::Control)
                .await
                .unwrap()
                .unwrap(),
            ControllerMsg::SelectDisplay { index: 2 }
        ));
        drop(send);

        // Host -> controller direction: malformed ModuleRefusal is skipped as well.
        let (mut sealer, opener) = test_lane(true);
        let (frames_tx, frames) = mpsc::unbounded_channel();
        let mut merge = Merge::new(SessionLane::Control, opener, frames);
        let (client, server) = crate::tests::quic_pair().await;
        let mut send = client.open_uni().await.unwrap();
        for payload in [
            framing::to_vec(&HostMsg::MediaPath { direct: false }),
            malformed_new_variant(33),
            framing::to_vec(&HostMsg::MediaPath { direct: true }),
        ] {
            send.write_all(&sealed_frame(&mut sealer, &payload))
                .await
                .unwrap();
        }
        frames_tx
            .send(LaneStream {
                recv: server.accept_uni().await.unwrap(),
                via: Via::Relay,
            })
            .ok();
        assert!(matches!(
            next_msg::<HostMsg>(&mut merge, SessionLane::Control)
                .await
                .unwrap()
                .unwrap(),
            HostMsg::MediaPath { direct: false }
        ));
        assert!(matches!(
            next_msg::<HostMsg>(&mut merge, SessionLane::Control)
                .await
                .unwrap()
                .unwrap(),
            HostMsg::MediaPath { direct: true }
        ));
        drop(send);
    }
}
