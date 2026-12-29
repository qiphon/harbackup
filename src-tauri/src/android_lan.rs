//! Android document handles stay in the plugin. One native command streams the
//! entire selection, including when WebView timers and callbacks are suspended.
use crate::{lan, lan_sharing};
use autobackup_lan::{sharing::{Sharing, library::Kind}, web::Room};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    os::fd::FromRawFd,
    sync::{Arc, LazyLock, Mutex},
};
use tauri::{AppHandle, Manager, WebviewWindow};
use tokio::{fs::File, io::AsyncReadExt, sync::watch};

static CANCEL: LazyLock<Mutex<HashMap<String, watch::Sender<bool>>>> =
    LazyLock::new(Default::default);
const STOPPED: &str = "已停止文件发送。";
const READ_ERROR: &str = "无法读取所选文件，请重新选择。";

fn main_view(window: &WebviewWindow) -> Result<&AppHandle, String> {
    if window.label() != "main" {
        return Err("仅主窗口可发送文件。".into());
    }
    Ok(window.app_handle())
}

#[tauri::command]
pub async fn pick_lan_files(window: WebviewWindow, images: bool) -> Result<Value, String> {
    lan_sharing::native(
        main_view(&window)?,
        "pickLanFiles",
        json!({"images":images}),
    )
    .await
    .map_err(|_| "无法读取选择的文件，请选择有明确大小的本地文件，每次最多 512 个。".into())
}

#[derive(Deserialize)]
struct Descriptor {
    fd: i32,
}

async fn open(app: &AppHandle, key: &str) -> Result<File, String> {
    let source: Descriptor = lan_sharing::native(app, "openLanSource", json!({"id":key}))
        .await
        .map_err(|_| READ_ERROR)?;
    if source.fd < 0 {
        return Err(READ_ERROR.into());
    }
    // SAFETY: the private plugin's ParcelFileDescriptor.detachFd() transfers
    // sole ownership. The UI supplies only a random picker ID, never an fd.
    Ok(File::from_std(unsafe {
        std::fs::File::from_raw_fd(source.fd)
    }))
}

#[tauri::command]
pub async fn preview_lan_file(
    window: WebviewWindow,
    id: String,
) -> Result<tauri::ipc::Response, String> {
    let mut data = Vec::new();
    const LIMIT: u64 = 20 * 1024 * 1024;
    open(main_view(&window)?, &id)
        .await?
        .take(LIMIT + 1)
        .read_to_end(&mut data)
        .await
        .map_err(|_| READ_ERROR)?;
    if data.len() as u64 > LIMIT {
        return Err(READ_ERROR.into());
    }
    Ok(tauri::ipc::Response::new(data))
}

#[tauri::command]
pub fn cancel_lan_files(window: WebviewWindow, id: String) -> Result<(), String> {
    main_view(&window)?;
    if let Some(signal) = CANCEL.lock().unwrap().get(&id) {
        signal.send_replace(true);
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct Document {
    id: String,
    name: String,
    size: u64,
}

enum Target {
    Peer(Arc<Sharing>, String),
    Library(Arc<Sharing>, String, Kind),
    Shared(Arc<Sharing>),
    Web(Arc<Room>),
}

impl Target {
    async fn begin(&self, app: &AppHandle, file: &Document) -> Result<String, String> {
        match self {
            Self::Peer(s, link) => s.start_upload(link.clone(), &file.name, file.size).await,
            Self::Library(s, link, kind) => {
                let dir = app.path().app_cache_dir().map_err(|_| READ_ERROR)?;
                s.library_begin(link, *kind, &dir, &file.name, file.size).await
            }
            Self::Shared(s) => {
                let dir = app
                    .path()
                    .app_cache_dir()
                    .map_err(|_| READ_ERROR)?
                    .join("room-files");
                s.room.begin_file(&dir, &file.name, file.size).await
            }
            Self::Web(room) => Ok(room.begin(&file.name, file.size).await?),
        }
    }

    async fn write(&self, id: &str, offset: u64, data: &[u8]) -> Result<(), String> {
        match self {
            Self::Peer(s, _) => s.upload_chunk(id, offset, data).await,
            Self::Library(s, ..) => s.library_append(id, offset, data).await,
            Self::Shared(s) => s.room.append_file(id, offset, data).await,
            Self::Web(room) => Ok(room.append(id, offset, data).await?),
        }
    }

    async fn finish(&self, id: &str, cancel: bool) -> Result<(), String> {
        match self {
            Self::Peer(s, _) => s.finish_upload(id, cancel).await,
            Self::Library(s, ..) => s.library_finish(id, cancel).await,
            Self::Shared(s) => s.room.finish_file(id, cancel).await,
            Self::Web(room) => {
                if cancel {
                    room.cancel(id).await;
                }
                Ok(())
            }
        }
    }
}

#[tauri::command]
pub async fn send_lan_files(
    window: WebviewWindow,
    kind: String,
    link: String,
    items: Vec<Document>,
    updates: tauri::ipc::Channel<Value>,
) -> Result<Vec<String>, String> {
    let app = main_view(&window)?;
    let (target, mut closed) = if kind == "web" {
        let state = app.state::<lan::Transfer>();
        let slot = state.0.lock().await;
        let session = slot.as_ref().filter(|s| s.url == link).ok_or(STOPPED)?;
        (
            Target::Web(session.web().ok_or(STOPPED)?),
            session.shutdown_signal(),
        )
    } else {
        let (sharing, closed) = lan_sharing::session_files(app).await?;
        match kind.as_str() {
            "peer" => (Target::Peer(sharing, link), closed),
            "photos" => (Target::Library(sharing, link, Kind::Photos), closed),
            "files" => (Target::Library(sharing, link, Kind::Files), closed),
            "room" if sharing.room.code == link => (Target::Shared(sharing), closed),
            _ => return Err(STOPPED.into()),
        }
    };
    let key = items.first().ok_or(READ_ERROR)?.id.clone();
    let (signal, mut cancelled) = watch::channel(false);
    {
        let mut tasks = CANCEL.lock().unwrap();
        if tasks.contains_key(&key) {
            return Err("文件正在发送。".into());
        }
        tasks.insert(key.clone(), signal);
    }
    let send = async {
        let mut ids = Vec::new();
        for (index, item) in items.iter().enumerate() {
            let mut file = open(app, &item.id).await?;
            let id = target.begin(app, item).await?;
            let transfer = async {
                let mut data = vec![0; 256 * 1024];
                let mut offset = 0u64;
                let mut last = std::time::Instant::now();
                while offset < item.size {
                    let n = file.read(&mut data).await.map_err(|_| READ_ERROR)?;
                    if n == 0 || offset + n as u64 > item.size {
                        return Err(READ_ERROR.to_string());
                    }
                    target.write(&id, offset, &data[..n]).await?;
                    offset += n as u64;
                    if last.elapsed().as_millis() >= 250 {
                        let _ = updates.send(json!({"index":index, "bytes":offset}));
                        last = std::time::Instant::now();
                    }
                }
                if item.size == 0 && kind == "web" {
                    target.write(&id, 0, &[]).await?;
                }
                target.finish(&id, false).await
            };
            let result = tokio::select! {
                biased;
                _ = cancelled.wait_for(|v| *v) => Err(STOPPED.into()),
                _ = closed.wait_for(|v| *v) => Err(STOPPED.into()),
                result = transfer => result,
            };
            if let Err(e) = result {
                let _ = target.finish(&id, true).await;
                return Err(e);
            }
            let _ = updates.send(json!({"index":index, "bytes":item.size, "sent":id}));
            ids.push(id);
        }
        Ok(ids)
    }
    .await;
    CANCEL.lock().unwrap().remove(&key);
    send
}
