//! A temporary invitation has its own conversation. Paired devices never join it.
use super::*;
use axum::{Json, extract::Query};
use futures_util::StreamExt;
use std::{collections::VecDeque, time::Instant};
use tempfile::TempPath;
use tokio::sync::Mutex;

const HISTORY: usize = 100;
const TEXT_LIMIT: usize = 64 * 1024;
pub(super) const JSON_LIMIT: usize = TEXT_LIMIT * 6 + 1024; // Escaped Unicode and JSON fields.

#[derive(Clone, Serialize)]
pub struct Message {
    pub seq: u64,
    pub id: String,
    pub from: &'static str,
    pub kind: &'static str,
    pub text: String,
    pub bytes: u64,
    #[serde(skip)]
    file: Option<Arc<TempPath>>,
}

struct Upload {
    message: Message,
    file: fs::File,
    written: u64,
}

pub struct Room {
    directory: PathBuf,
    feed: Mutex<VecDeque<Message>>,
    last_seen: Mutex<Option<Instant>>,
    pending: Mutex<Option<Upload>>,
}

impl Room {
    pub(super) fn new(directory: PathBuf) -> Self {
        Self {
            directory,
            feed: Mutex::default(),
            last_seen: Mutex::default(),
            pending: Mutex::default(),
        }
    }

    async fn publish(&self, mut message: Message) {
        let mut feed = self.feed.lock().await;
        message.seq = feed.back().map_or(1, |last| last.seq + 1);
        if feed.len() == HISTORY {
            feed.pop_front();
        }
        feed.push_back(message);
    }

    pub async fn connected(&self) -> bool {
        self.last_seen
            .lock()
            .await
            .is_some_and(|seen| seen.elapsed() < Duration::from_secs(6))
    }

    pub async fn messages(&self, after: u64) -> Vec<Message> {
        self.feed
            .lock()
            .await
            .iter()
            .filter(|m| m.seq > after)
            .cloned()
            .collect()
    }

    async fn text(&self, from: &'static str, kind: &str, text: String) -> Result<(), &'static str> {
        let kind = match kind {
            "chat" => "chat",
            "clipboard" => "clipboard",
            _ => return Err("消息类型无效"),
        };
        if text.trim().is_empty() || text.len() > TEXT_LIMIT {
            return Err("内容不能为空或超过 64 KiB");
        }
        self.publish(Message {
            seq: 0,
            id: Uuid::new_v4().simple().to_string(),
            from,
            kind,
            text,
            bytes: 0,
            file: None,
        })
        .await;
        Ok(())
    }

    pub async fn send(&self, kind: &str, text: String) -> Result<(), &'static str> {
        self.text("app", kind, text).await
    }

    pub(super) async fn received(&self, record: Record) {
        self.publish(Message {
            seq: 0,
            id: record.id,
            from: "web",
            kind: "file",
            text: record.name,
            bytes: record.bytes,
            file: None,
        })
        .await;
    }

    // The app selects a File in the webview. Only publish it after the last
    // chunk arrives. No file path supplied by either client is ever opened.
    pub async fn begin(&self, name: &str, bytes: u64) -> Result<String, &'static str> {
        let name = safe_name(name).ok_or("文件名无效")?;
        if bytes > MAX_BYTES {
            return Err("单个文件不能超过 10 GiB");
        }
        fs::create_dir_all(&self.directory)
            .await
            .map_err(|_| "无法创建分享目录")?;
        let (file, path) = tempfile::NamedTempFile::new_in(&self.directory)
            .map_err(|_| "无法创建临时文件")?
            .into_parts();
        let id = Uuid::new_v4().simple().to_string();
        *self.pending.lock().await = Some(Upload {
            message: Message {
                seq: 0,
                id: id.clone(),
                from: "app",
                kind: "file",
                text: name,
                bytes,
                file: Some(Arc::new(path)),
            },
            file: fs::File::from_std(file),
            written: 0,
        });
        Ok(id)
    }

    pub async fn cancel(&self, id: &str) {
        self.pending.lock().await.take_if(|u| u.message.id == id);
    }

    pub async fn append(&self, id: &str, offset: u64, data: &[u8]) -> Result<(), &'static str> {
        let mut pending = self.pending.lock().await;
        let upload = pending
            .as_mut()
            .filter(|u| u.message.id == id)
            .ok_or("文件分享已中断")?;
        if offset != upload.written || data.len() as u64 > upload.message.bytes - offset {
            return Err("文件长度不匹配");
        }
        upload
            .file
            .write_all(data)
            .await
            .map_err(|_| "无法写入临时文件")?;
        upload.written += data.len() as u64;
        if upload.written == upload.message.bytes {
            upload.file.flush().await.map_err(|_| "无法保存临时文件")?;
            let complete = pending.take().unwrap();
            drop(complete.file);
            self.publish(complete.message).await;
        }
        Ok(())
    }
}

fn room<'a>(receiver: &'a Receiver, token: &str) -> Result<&'a Room, HttpError> {
    authorized(receiver, token)?;
    receiver
        .web
        .as_deref()
        .ok_or((StatusCode::NOT_FOUND, "链接无效"))
}

#[derive(Deserialize)]
pub(super) struct Cursor {
    #[serde(default)]
    after: u64,
}

pub(super) async fn messages(
    State(receiver): State<Receiver>,
    RoutePath(token): RoutePath<String>,
    Query(cursor): Query<Cursor>,
) -> Result<Response, HttpError> {
    let room = room(&receiver, &token)?;
    *room.last_seen.lock().await = Some(Instant::now());
    let updates = room.messages(cursor.after).await;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(updates)).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Post {
    kind: String,
    text: String,
}

pub(super) async fn post_message(
    State(receiver): State<Receiver>,
    RoutePath(token): RoutePath<String>,
    Json(post): Json<Post>,
) -> Result<StatusCode, HttpError> {
    room(&receiver, &token)?
        .text("web", &post.kind, post.text)
        .await
        .map_err(|error| (StatusCode::BAD_REQUEST, error))?;
    Ok(StatusCode::CREATED)
}

pub(super) async fn download(
    State(receiver): State<Receiver>,
    RoutePath((token, id)): RoutePath<(String, String)>,
) -> Result<Response, HttpError> {
    let room = room(&receiver, &token)?;
    let message = room.feed.lock().await.iter().find(|m| m.id == id).cloned();
    let missing = (StatusCode::NOT_FOUND, "文件未分享或已过期");
    let message = message.ok_or(missing)?;
    let path = message.file.ok_or(missing)?;
    let permit = receiver
        .slots
        .try_acquire_owned()
        .map_err(|_| (StatusCode::TOO_MANY_REQUESTS, "传输繁忙，请重试"))?;
    let file = fs::File::open(&*path).await.map_err(|_| missing)?;
    let mut stop = receiver.stop;
    let stream = ReaderStream::new(file).inspect(move |chunk| {
        if let Ok(data) = chunk {
            receiver.traffic.fetch_add(data.len() as u64, std::sync::atomic::Ordering::Relaxed);
        }
    }).take_until(async move {
        let _permit = permit;
        let _ = stop.wait_for(|stop| *stop).await;
    });
    Ok((
        [
            (header::CONTENT_TYPE, "application/octet-stream".to_owned()),
            (header::CONTENT_DISPOSITION, attachment(&message.text)),
            (header::CONTENT_LENGTH, message.bytes.to_string()),
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
        ],
        Body::from_stream(stream),
    )
        .into_response())
}
