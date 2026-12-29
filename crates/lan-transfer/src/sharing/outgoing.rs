// A paired file goes straight to the selected device's existing PUT endpoint.
// Never put it in the browser room or accept a filesystem path from a webview.
use super::Sharing;
use crate::{MAX_BYTES, invite_url, safe_name};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;
use tokio::{
    io::{AsyncWriteExt, DuplexStream, duplex},
    task::JoinHandle,
    time::timeout,
};
use tokio_util::io::ReaderStream;

const CHUNK: usize = 256 * 1024;
const STALL: Duration = Duration::from_secs(40);
const FAILED: &str = "传输中断，请检查设备连接和接收端空间。";

// One slot per pairing. Dropping a peer also cancels its unfinished file.
pub(super) struct Pending {
    id: String,
    active: Instant,
    file: Arc<Mutex<Upload>>,
}

struct Upload {
    name: String,
    size: u64,
    offset: u64,
    // Keep the final chunk until the user commits. A cancelled transfer
    // cannot accidentally turn into a complete file at the receiver.
    tail: Vec<u8>,
    request: Option<reqwest::RequestBuilder>,
    stream: Option<(DuplexStream, JoinHandle<Result<(), String>>)>,
}

impl Drop for Upload {
    fn drop(&mut self) {
        if let Some((_, task)) = &self.stream {
            task.abort();
        }
    }
}

async fn send(request: reqwest::RequestBuilder) -> Result<(), String> {
    let response = request.send().await.map_err(|_| FAILED)?;
    match response.status().as_u16() {
        201 => Ok(()),
        403 | 404 | 410 => Err("配对已失效，请重新连接。".into()),
        429 | 503 => Err("对方正忙，请稍后重试。".into()),
        _ => Err(FAILED.into()),
    }
}

impl Upload {
    async fn write(&mut self, bytes: &[u8]) -> Result<(), String> {
        if let Some(request) = self.request.take() {
            let (writer, reader) = duplex(2 * CHUNK);
            let body = reqwest::Body::wrap_stream(ReaderStream::with_capacity(reader, 65536));
            self.stream = Some((writer, tokio::spawn(send(request.body(body)))));
        }
        let (writer, _) = self.stream.as_mut().ok_or(FAILED)?;
        timeout(STALL, writer.write_all(bytes))
            .await
            .map_err(|_| FAILED)?
            .map_err(|_| FAILED.to_owned())
    }

    async fn commit(mut self) -> Result<(), String> {
        // Small and empty files need no streaming task.
        let tail = std::mem::take(&mut self.tail);
        if let Some(request) = self.request.take() {
            return timeout(STALL, send(request.body(tail)))
                .await
                .map_err(|_| FAILED)?;
        }
        self.write(&tail).await?;
        let (writer, task) = self.stream.as_mut().ok_or(FAILED)?;
        writer.shutdown().await.map_err(|_| FAILED)?;
        timeout(STALL, task)
            .await
            .map_err(|_| FAILED)?
            .map_err(|_| FAILED)?
    }
}

impl Sharing {
    pub async fn start_upload(
        &self,
        link: String,
        name: &str,
        size: u64,
    ) -> Result<String, String> {
        let name = safe_name(name).ok_or("文件名无效，请重命名后发送。")?;
        if size > MAX_BYTES {
            return Err("单个文件不能超过 10 GiB。".into());
        }
        let mut url = invite_url(&link).ok_or("设备连接已失效。")?;
        url.path_segments_mut()
            .map_err(|_| "地址无效")?
            .push("files")
            .push(&name);
        let request = self
            .client()?
            .put(url)
            .header(reqwest::header::CONTENT_LENGTH, size)
            .timeout(Duration::from_secs(6 * 3600));
        let id = uuid::Uuid::new_v4().simple().to_string();
        let mut peers = self.peers.lock().await;
        let peer = peers.get_mut(&link).ok_or("请先配对设备。")?;
        if peer
            .upload
            .as_ref()
            .is_some_and(|p| p.active.elapsed() < Duration::from_secs(90))
        {
            return Err("有文件正在发送，请稍后重试。".into());
        }
        peer.upload = Some(Pending {
            id: id.clone(),
            active: Instant::now(),
            file: Arc::new(Mutex::new(Upload {
                name,
                size,
                offset: 0,
                tail: Vec::new(),
                request: Some(request),
                stream: None,
            })),
        });
        Ok(id)
    }

    pub async fn upload_chunk(&self, id: &str, offset: u64, bytes: &[u8]) -> Result<(), String> {
        // Never hold the peer registry lock during network I/O.
        let (pending, mut lifetime) = {
            let mut peers = self.peers.lock().await;
            peers
                .values_mut()
                .find_map(|peer| {
                    let pending = peer.upload.as_mut().filter(|p| p.id == id)?;
                    pending.active = Instant::now();
                    Some((pending.file.clone(), peer.lifetime.subscribe()))
                })
                .ok_or("文件任务已结束。")?
        };
        let mut file = pending.lock().await;
        if file.offset != offset
            || bytes.is_empty()
            || bytes.len() > CHUNK
            || bytes.len() as u64 > file.size - offset
        {
            return Err("文件分片位置或长度无效。".into());
        }
        if offset + bytes.len() as u64 == file.size {
            file.tail.extend_from_slice(bytes);
        } else {
            tokio::select! {
                _ = lifetime.changed() => return Err("设备已断开。".into()),
                result = file.write(bytes) => result?,
            }
        }
        file.offset += bytes.len() as u64;
        self.traffic.fetch_add(bytes.len() as u64, std::sync::atomic::Ordering::Relaxed);
        Ok(())
    }

    pub async fn finish_upload(&self, id: &str, cancel: bool) -> Result<(), String> {
        let (pending, link, mut lifetime) = {
            let mut peers = self.peers.lock().await;
            peers
                .values_mut()
                .find_map(|peer| {
                    let pending = peer.upload.take_if(|p| p.id == id)?;
                    Some((
                        pending.file,
                        peer.device.link.clone(),
                        peer.lifetime.subscribe(),
                    ))
                })
                .ok_or("文件任务已结束。")?
        };
        if cancel {
            return Ok(());
        }
        let file = Arc::try_unwrap(pending)
            .map_err(|_| "文件仍在写入。")?
            .into_inner();
        if file.offset != file.size {
            return Err("文件不完整，请重试。".into());
        }
        let (name, size) = (file.name.clone(), file.size);
        tokio::select! {
            _ = lifetime.changed() => return Err("设备已断开。".into()),
            result = file.commit() => result?,
        }
        if let Some(peer) = self.peers.lock().await.get_mut(&link) {
            peer.record(true, name, Some((size, id.to_owned())));
        }
        Ok(())
    }
}
