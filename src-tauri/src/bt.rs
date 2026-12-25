use crate::bt_engine as engine;
use serde_json::Value;
use std::sync::Arc;
use tauri::{AppHandle, Manager, State};

#[derive(Default)]
pub struct Downloads(tokio::sync::OnceCell<Arc<librqbit::Session>>);

#[tauri::command]
pub async fn bt_tasks(
    app: AppHandle,
    window: tauri::WebviewWindow,
    downloads: State<'_, Downloads>,
    action: String,
    id: Option<usize>,
    magnet: Option<String>,
    bytes: Option<Vec<u8>>,
    folder: Option<String>,
    seed_id: Option<String>,
) -> Result<Vec<Value>, String> {
    if window.label() != "main" {
        return Err("请从主窗口管理下载。".into());
    }
    let data = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "无法访问应用目录。")?;
    let state = data.join("bt-session");
    if action == "list" && downloads.0.get().is_none() && !state.join("session.json").is_file() {
        return Ok(vec![]);
    }
    #[cfg(mobile)]
    let root = data.join("BT");
    #[cfg(not(mobile))]
    let root = app
        .path()
        .download_dir()
        .map_err(|_| "无法访问下载目录。")?
        .join("AutoBackup-BT");
    let session = downloads
        .0
        .get_or_try_init(|| engine::start(root, state))
        .await?;
    match action.as_str() {
        "list" => (),
        "add" => {
            let bytes = match seed_id {
                Some(key) => Some(crate::browser::seed(&app, &key)?),
                None => bytes,
            };
            engine::add(session, magnet, bytes, folder.as_deref().unwrap_or("")).await?;
        }
        #[cfg(mobile)]
        "export" => export(&app, session, id.ok_or("需要任务编号。")?).await?,
        _ => engine::control(session, id.ok_or("需要任务编号。")?, &action).await?,
    }
    Ok(engine::rows(session))
}

#[cfg(mobile)]
async fn export(
    app: &AppHandle,
    session: &Arc<librqbit::Session>,
    id: usize,
) -> Result<(), String> {
    let handle = session.get(id.into()).ok_or("找不到任务。")?;
    if !handle.stats().finished {
        return Err("请等待下载完成。".into());
    }
    let details = librqbit::Api::new(session.clone(), None)
        .api_torrent_details(id.into())
        .map_err(|_| "读取文件失败。")?;
    let dir = std::path::PathBuf::from(details.output_folder);
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|_| "无法打开缓存目录。")?;
    for file in details
        .files
        .unwrap_or_default()
        .into_iter()
        .filter(|f| f.included && !f.attributes.padding)
    {
        let path = dir.join(file.components.iter().collect::<std::path::PathBuf>());
        let name = file.components.last().ok_or("无效文件名。")?;
        let tmp = tempfile::NamedTempFile::new_in(&cache).map_err(|_| "创建临时文件失败。")?;
        tokio::fs::copy(path, tmp.path())
            .await
            .map_err(|_| "导出失败，请检查可用空间。")?;
        let _: Value = tauri_plugin_autobackup_permissions::handle(app)
            .run_mobile_plugin_async(
                "saveBrowserDownload",
                serde_json::json!({"path":tmp.path(),"name":name}),
            )
            .await
            .map_err(|_| "无法导出到下载目录。")?;
    }
    Ok(())
}
