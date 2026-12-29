//! Only the main app can choose, revoke or read a paired library.
use crate::{lan, lan_sharing};
use autobackup_lan::sharing::library::{Catalog, Kind};
use tauri::{AppHandle, Manager, WebviewWindow};

fn main_view(window: &WebviewWindow) -> Result<&AppHandle, String> {
    if window.label() != "main" {
        return Err("仅主窗口可管理同步内容。".into());
    }
    Ok(window.app_handle())
}

#[tauri::command]
pub async fn lan_library(
    window: WebviewWindow,
    link: String,
    action: String,
    kind: Option<Kind>,
    enabled: Option<bool>,
    id: Option<String>,
) -> Result<Catalog, String> {
    let sharing = lan_sharing::shared(main_view(&window)?).await?;
    match action.as_str() {
        "status" => sharing.local_library(&link).await,
        "set" => {
            sharing
                .library_set(
                    &link,
                    kind.ok_or("缺少同步类型。")?,
                    enabled.ok_or("缺少开关状态。")?,
                )
                .await
        }
        "remove" => {
            sharing
                .library_remove(&link, &id.ok_or("缺少文件编号。")?)
                .await
        }
        _ => Err("无效的同步操作。".into()),
    }
}

#[tauri::command]
pub async fn library_file_start(
    window: WebviewWindow,
    link: String,
    kind: Kind,
    name: String,
    size: u64,
) -> Result<String, String> {
    let app = main_view(&window)?;
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|_| "无法打开缓存目录。")?;
    lan_sharing::shared(app)
        .await?
        .library_begin(&link, kind, &cache, &name, size)
        .await
}

#[tauri::command]
pub async fn library_file_finish(
    window: WebviewWindow,
    id: String,
    cancel: bool,
) -> Result<(), String> {
    lan_sharing::shared(main_view(&window)?)
        .await?
        .library_finish(&id, cancel)
        .await
}

#[tauri::command]
pub async fn lan_library_remote(
    window: WebviewWindow,
    link: String,
    revision: Option<u64>,
) -> Result<Option<Catalog>, String> {
    lan_sharing::shared(main_view(&window)?)
        .await?
        .remote_library(&link, revision)
        .await
}

#[tauri::command]
pub async fn lan_library_preview(
    window: WebviewWindow,
    link: String,
    id: String,
) -> Result<tauri::ipc::Response, String> {
    let (sharing, mut stopped) = lan_sharing::session_files(main_view(&window)?).await?;
    tokio::select! {
        _ = stopped.wait_for(|v| *v) => Err("共享已关闭。".into()),
        result = sharing.library_preview(&link, &id) => result.map(tauri::ipc::Response::new),
    }
}

#[tauri::command]
pub async fn lan_library_save(
    window: WebviewWindow,
    link: String,
    id: String,
) -> Result<String, String> {
    let app = main_view(&window)?;
    let (sharing, mut stopped) = lan_sharing::session_files(app).await?;
    let directory = lan::directory(app)?;
    let record = tokio::select! {
        _ = stopped.wait_for(|v| *v) => return Err("共享已关闭。".into()),
        result = sharing.library_save(&link, &id, &directory) => result?,
    };
    lan::lan_download(app.clone(), record.id)
        .await
        .map_err(|_| "已接收，可在传输记录中重试保存。".to_owned())
}
