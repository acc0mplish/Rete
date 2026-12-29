use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixStream,
    sync::mpsc,
    task::JoinHandle,
};

pub(super) struct SocketGuard {
    outgoing: mpsc::Sender<&'static [u8]>,
    connection: JoinHandle<()>,
}

impl SocketGuard {
    pub(super) fn new(stream: UnixStream) -> Self {
        let (outgoing, mut pending) = mpsc::channel::<&'static [u8]>(1);
        let connection = tokio::spawn(async move {
            let (mut reader, mut writer) = stream.into_split();
            let read = async {
                let mut buffer = [0; 256];
                while let Ok(1..) = reader.read(&mut buffer).await {}
            };
            let write = async {
                while let Some(data) = pending.recv().await {
                    if writer.write_all(data).await.is_err() {
                        break;
                    }
                }
            };
            // End both halves on peer EOF or an error in either direction.
            tokio::select! {
                _ = read => {}
                _ = write => {}
            }
        });
        Self {
            outgoing,
            connection,
        }
    }

    pub(super) fn queue(&self, data: &'static [u8]) -> Option<()> {
        self.outgoing.try_send(data).ok()
    }

    pub(super) fn is_closed(&self) -> bool {
        self.outgoing.is_closed()
    }
}

impl Drop for SocketGuard {
    fn drop(&mut self) {
        // Cancellation drops both halves and the receiver without flushing its queue.
        self.connection.abort();
    }
}
