use crate::baidu_auth::AuthSession;
use baidu_netdisk::{BaiduClient, DriveItem, DriveSource, Error, Playback};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{
    AppHandle, Manager, State,
    http::{Request, Response},
};
use uuid::Uuid;

// Directory listings, thumbnails and filemetas use the same API host.
// Keep the connection pool warm, never the credentials or signed file links.
// Only call from blocking workers. Failed client creation can be retried.
fn browse_client() -> Result<&'static BaiduClient, Error> {
    static CLIENT: OnceLock<BaiduClient> = OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client);
    }
    let client = BaiduClient::new()?;
    Ok(CLIENT.get_or_init(|| client))
}

#[derive(serde::Serialize)]
pub struct Page {
    items: Vec<DriveItem>,
    more: bool,
}

#[tauri::command]
pub async fn drive_list(
    app: AppHandle,
    auth: State<'_, AuthSession>,
    directory: String,
    offset: usize,
) -> Result<Page, String> {
    let (tokens, _) = auth.config_backup_credentials(&app).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let (items, more) =
            browse_client()?.list_drive(&tokens.access_token, &directory, offset)?;
        Ok::<_, Error>(Page { items, more })
    })
    .await
    .map_err(|_| "读取任务中断")?
    .map_err(|e| format!("无法读取目录，请检查网盘授权及应用的文件列表权限（{e}）。"))
}

#[tauri::command]
pub async fn drive_thumbnail(
    app: AppHandle,
    auth: State<'_, AuthSession>,
    directory: String,
    id: String,
) -> Result<tauri::ipc::Response, String> {
    let id = id.parse::<u64>().map_err(|_| "文件编号无效")?;
    let (tokens, _) = auth.config_backup_credentials(&app).await?;
    tauri::async_runtime::spawn_blocking(move || {
        browse_client()?.thumbnail(&tokens.access_token, &directory, id)
    })
    .await
    .map_err(|_| "读取缩略图中断")?
    .map(tauri::ipc::Response::new)
    .map_err(|_| "缩略图暂不可用".to_owned())
}

#[tauri::command]
pub async fn drive_delete(
    app: AppHandle,
    auth: State<'_, AuthSession>,
    directory: String,
    id: String,
    name: String,
    folder: bool,
) -> Result<(), String> {
    let id = id.parse::<u64>().map_err(|_| "文件编号无效")?;
    let (tokens, _) = auth.config_backup_credentials(&app).await?;
    tauri::async_runtime::spawn_blocking(move || {
        BaiduClient::new()?.delete_drive_item(&tokens.access_token, &directory, id, &name, folder)
    })
    .await
    .map_err(|_| "删除任务中断，请刷新目录确认结果。")?
    .map_err(|e| match e {
        Error::InvalidInput(_) => "文件或文件夹已变化，或路径无效，请刷新目录后再试。".to_owned(),
        _ => format!("未能确认删除结果，请刷新目录并检查网盘文件管理权限（{e}）。"),
    })
}

#[tauri::command]
pub async fn drive_download(
    app: AppHandle,
    auth: State<'_, AuthSession>,
    directory: String,
    id: String,
) -> Result<String, String> {
    let id = id.parse::<u64>().map_err(|_| "文件编号无效")?;
    let (tokens, _) = auth.config_backup_credentials(&app).await?;
    #[cfg(target_os = "android")]
    let destination = app.path().app_cache_dir();
    #[cfg(not(target_os = "android"))]
    let destination = app
        .path()
        .download_dir()
        .or_else(|_| app.path().document_dir());
    let destination = destination.map_err(|_| "无法定位下载目录")?;
    let (file, name) = tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(&destination)?;
        let mut file = tempfile::NamedTempFile::new_in(destination)?;
        let path = BaiduClient::new()?.download_file_backup(
            &tokens.access_token,
            &directory,
            id,
            &mut file,
        )?;
        let name = crate::file_backup::stored_name(path.rsplit('/').next().unwrap_or_default());
        if name.is_empty() {
            return Err(Error::Protocol("filename"));
        }
        Ok((file, name))
    })
    .await
    .map_err(|_| "下载中断")?
    .map_err(|e| format!("下载失败，请检查下载权限（{e}）。"))?;
    #[cfg(target_os = "android")]
    {
        let result = tauri_plugin_autobackup_permissions::handle(&app)
            .run_mobile_plugin_async::<serde_json::Value>(
                "saveBackupDownload",
                serde_json::json!({"path":file.path(),"name":name}),
            )
            .await
            .map_err(|_| "保存失败")?;
        Ok(if result["saved"] == true {
            "文件已保存"
        } else {
            "已取消保存"
        }
        .to_owned())
    }
    #[cfg(not(target_os = "android"))]
    {
        let path = file.path().with_file_name(name);
        file.persist_noclobber(&path)
            .map_err(|_| "保存失败，请检查是否已有同名文件")?;
        Ok(format!("已保存到 {}", path.display()))
    }
}

struct Media {
    ticket: String,
    source: DriveSource,
    mime: &'static str,
    playback: Option<Playback>,
}

#[derive(serde::Serialize)]
#[serde(untagged)]
pub enum PreviewLocation {
    Image(String),
    Stream {
        ticket: String,
        url: String,
        native_video: bool,
    },
}

#[derive(Default)]
pub struct Preview {
    active: Mutex<Option<Arc<Media>>>,
    latest: Mutex<String>,
}

fn media_type(path: &str) -> Option<&'static str> {
    let path = path.trim_end();
    Some(
        match path.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
            "jpg" | "jpeg" => "image/jpeg",
            "png" => "image/png",
            "webp" => "image/webp",
            "gif" => "image/gif",
            "avif" => "image/avif",
            "bmp" => "image/bmp",
            "heic" => "image/heic",
            "heif" => "image/heif",
            "tif" | "tiff" => "image/tiff",
            "mp3" => "audio/mpeg",
            "m4a" => "audio/mp4",
            "aac" => "audio/aac",
            "wav" => "audio/wav",
            "flac" => "audio/flac",
            "ogg" | "oga" | "opus" => "audio/ogg",
            "weba" => "audio/webm",
            "mp4" | "m4v" => "video/mp4",
            "webm" => "video/webm",
            "mov" => "video/quicktime",
            "ogv" => "video/ogg",
            "mkv" => "video/x-matroska",
            "3gp" => "video/3gpp",
            _ => return None,
        },
    )
}

#[tauri::command]
pub async fn drive_preview(
    app: AppHandle,
    webview: tauri::Webview,
    progress: Option<tauri::ipc::JavaScriptChannelId>,
    auth: State<'_, AuthSession>,
    preview: State<'_, Preview>,
    directory: String,
    id: String,
) -> Result<PreviewLocation, String> {
    let progress = progress.map(|channel| channel.channel_on(webview));
    let id = id.parse::<u64>().map_err(|_| "文件编号无效")?;
    let ticket = Uuid::new_v4().to_string();
    *preview.latest.lock().unwrap() = ticket.clone();
    let source = tokio::time::timeout(std::time::Duration::from_secs(300), async {
        let (tokens, _) = auth.config_backup_credentials(&app).await?;
        tauri::async_runtime::spawn_blocking(move || {
            browse_client()?.drive_source(&tokens.access_token, &directory, id)
        })
        .await
        .map_err(|_| "预览中断")?
        .map_err(|e| format!("无法获取预览，请检查下载权限（{e}）。"))
    })
    .await
    .map_err(|_| "获取网盘链接超时，请重试。")??;
    let mime = media_type(source.path()).ok_or("格式不支持预览")?;
    if source.size() == 0 || (mime.starts_with("image/") && source.size() > 32 * 1024 * 1024) {
        return Err("空文件或图片超过 32 MiB，请下载后查看。".into());
    }
    let playback = match Playback::start(&source, mime, &ticket).await {
        Ok(stream) => Some(stream),
        Err(_) if mime.starts_with("image/") => None,
        Err(_) => return Err("无法启动本机媒体流。".into()),
    };
    let media = Arc::new(Media {
        playback,
        ticket,
        source,
        mime,
    });
    // A slow metadata response must not replace a newer open or retry.
    let latest = preview.latest.lock().unwrap();
    if *latest != media.ticket {
        return Err("已切换预览。".into());
    }
    let location = match &media.playback {
        Some(stream) => {
            // Register before the player can probe the first range.
            if mime.starts_with("video/")
                && let Some(progress) = progress
            {
                cache_video(&app, stream, progress);
            }
            PreviewLocation::Stream {
                ticket: media.ticket.clone(),
                url: stream.url().to_owned(),
                native_video: cfg!(target_os = "android") && mime.starts_with("video/"),
            }
        }
        None => PreviewLocation::Image(media.ticket.clone()),
    };
    *preview.active.lock().unwrap() = Some(media);
    Ok(location)
}

fn cache_video(
    app: &AppHandle,
    stream: &Playback,
    progress: tauri::ipc::Channel<Option<(u64, u64)>>,
) {
    let file = app.path().app_cache_dir().ok().and_then(|dir| {
        std::fs::create_dir_all(&dir).ok()?;
        tempfile::tempfile_in(dir).ok()
    });
    let Some(file) = file else {
        let _ = progress.send(None);
        return;
    };
    let updates = progress.clone();
    let download = stream.cache_video(file, move |done, total| {
        let _ = updates.send(Some((done, total)));
    });
    tauri::async_runtime::spawn(async move {
        if download.await.is_err() {
            let _ = progress.send(None);
        }
    });
}

// Only the active preview can be opened. Never forward a caller-supplied URI
// or the authenticated Baidu link to Android's media framework.
#[cfg(target_os = "android")]
#[tauri::command]
pub async fn drive_native_video(
    app: AppHandle,
    preview: State<'_, Preview>,
    ticket: String,
    position: i32,
) -> Result<(), String> {
    let url = preview
        .active
        .lock()
        .unwrap()
        .as_ref()
        .filter(|item| item.ticket == ticket && item.mime.starts_with("video/"))
        .and_then(|item| item.playback.as_ref())
        .map(|stream| stream.url().to_owned())
        .ok_or("预览已关闭，请重新打开。")?;
    let result = tauri_plugin_autobackup_permissions::handle(&app)
        .run_mobile_plugin_async::<serde_json::Value>(
            "playDriveVideo",
            serde_json::json!({"url":url, "position":position.max(0)}),
        )
        .await
        .map_err(|_| "无法打开 Android 播放器，请重试。")?;
    match result["error"].as_str() {
        Some("decode") => Err("系统播放器无法解码此视频，请下载后使用其他播放器。".into()),
        Some("timeout") => Err("系统播放器读取视频超时，请重试或下载原文件。".into()),
        Some(_) => Err("系统播放器读取视频失败，请重试或下载原文件。".into()),
        None => Ok(()),
    }
}

#[tauri::command]
pub fn drive_close(preview: State<'_, Preview>, ticket: String) {
    let mut active = preview.active.lock().unwrap();
    if active.as_ref().is_some_and(|item| item.ticket == ticket) {
        *active = None;
    }
}

fn bounds(range: Option<&str>, size: u64, video: bool) -> Option<(u64, u64)> {
    let last = size.checked_sub(1)?;
    let (start, end) = match range {
        None => (0, last),
        Some(value) => {
            let (a, b) = value.strip_prefix("bytes=")?.split_once('-')?;
            if a.is_empty() {
                (size.saturating_sub(b.parse().ok()?), last)
            } else {
                (
                    a.parse().ok()?,
                    if b.is_empty() {
                        last
                    } else {
                        last.min(b.parse().ok()?)
                    },
                )
            }
        }
    };
    (start <= end).then(|| {
        (
            start,
            if video {
                end.min(start.saturating_add(2 * 1024 * 1024 - 1))
            } else {
                end
            },
        )
    })
}

fn serve(item: &Media, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let size = item.source.size();
    let range = request.headers().get("range").and_then(|v| v.to_str().ok());
    let head = request.method() == "HEAD";
    let Some((start, end)) = bounds(range, size, !head && item.mime.starts_with("video/")) else {
        return Response::builder()
            .status(416)
            .header("Content-Range", format!("bytes */{size}"))
            .body(vec![])
            .unwrap();
    };
    let mut response = Response::builder()
        .header("Accept-Ranges", "bytes")
        .header("Cache-Control", "no-store")
        .header("Content-Type", item.mime)
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Length", end - start + 1);
    if range.is_some() || end + 1 < size {
        response = response
            .status(206)
            .header("Content-Range", format!("bytes {start}-{end}/{size}"));
    }
    if head {
        return response.body(vec![]).unwrap();
    }
    match BaiduClient::new().and_then(|client| client.media_bytes(&item.source, start, end)) {
        Ok(bytes) => response.body(bytes).unwrap(),
        Err(_) => Response::builder().status(502).body(vec![]).unwrap(),
    }
}

pub fn protocol(
    ctx: tauri::UriSchemeContext<'_, tauri::Wry>,
    request: Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    let active = ctx
        .app_handle()
        .state::<Preview>()
        .active
        .lock()
        .unwrap()
        .clone();
    if let Some(item) = active.filter(|item| {
        item.mime.starts_with("image/")
            && ctx.webview_label() == "main"
            && request.uri().path().strip_prefix('/') == Some(item.ticket.as_str())
    }) {
        tauri::async_runtime::spawn_blocking(move || responder.respond(serve(&item, request)));
    } else {
        responder.respond(
            Response::builder()
                .status(404)
                .body(Vec::<u8>::new())
                .unwrap(),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn photo_mime_types() {
        assert_eq!(media_type("/photos/假期.JPG "), Some("image/jpeg"));
        assert_eq!(media_type("/photos/a.HEIC"), Some("image/heic"));
        assert_eq!(media_type("/photos/a.heif"), Some("image/heif"));
        assert_eq!(media_type("/photos/a.TIF"), Some("image/tiff"));
        assert_eq!(media_type("/photos/a.tiff"), Some("image/tiff"));
    }

    #[test]
    fn audio_mime_types() {
        assert_eq!(media_type("/song.Mp3 "), Some("audio/mpeg"));
        assert_eq!(media_type("/song.MP3"), Some("audio/mpeg"));
        assert_eq!(media_type("/music/track.m4a"), Some("audio/mp4"));
        assert_eq!(media_type("/a.flac"), Some("audio/flac"));
        assert_eq!(media_type("/b.opus"), Some("audio/ogg"));
    }

    #[test]
    fn handles_seeks_and_caps_video_reads() {
        assert_eq!(bounds(Some("bytes=2-"), 10, true), Some((2, 9)));
        assert_eq!(bounds(Some("bytes=-3"), 10, true), Some((7, 9)));
        assert_eq!(bounds(None, 10_000_000, true), Some((0, 2_097_151)));
        assert_eq!(bounds(Some("bytes=10-"), 10, true), None);
        assert_eq!(bounds(Some("bytes=1-4,6-8"), 10, true), None);
        assert_eq!(media_type("/a.MP4"), Some("video/mp4"));
        assert_eq!(media_type("/a.svg"), None);
    }
}
