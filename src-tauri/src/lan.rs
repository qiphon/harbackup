use autobackup_lan::{Record, Session, invite_url, network};
use std::path::PathBuf;
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Mutex;

#[derive(Default)]
pub struct Transfer(Mutex<Option<Session>>);

pub(crate) fn directory(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("lan-received"))
        .map_err(|_| "无法打开应用数据目录。".into())
}

#[tauri::command]
pub async fn lan_start(app: AppHandle) -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        let result: serde_json::Value = tauri_plugin_autobackup_permissions::handle(&app)
            .run_mobile_plugin_async("requestLan", ())
            .await
            .map_err(|_| "无法申请局域网权限。")?;
        if result["granted"].as_bool() != Some(true) {
            return Err("请允许局域网访问，再点击开启接收。".into());
        }
    }
    let state = app.state::<Transfer>();
    let mut running = state.0.lock().await;
    if let Some(session) = running.as_ref().filter(|session| session.active()) {
        return Ok(session.url.clone());
    }
    let ip = network::select(&network::interfaces(), None)?.ip;
    let session = Session::start(directory(&app)?, ip)
        .await
        .map_err(|_| "无法开启接收，请检查局域网权限和网络连接。")?;
    let url = session.url.clone();
    *running = Some(session);
    Ok(url)
}

#[tauri::command]
pub async fn lan_stop(app: AppHandle) {
    app.state::<Transfer>().0.lock().await.take();
}

#[tauri::command]
pub async fn lan_status(app: AppHandle) -> Option<String> {
    app.state::<Transfer>()
        .0
        .lock()
        .await
        .as_ref()
        .filter(|session| session.active())
        .map(|session| session.url.clone())
}

#[tauri::command]
pub async fn lan_history(app: AppHandle) -> Result<Vec<Record>, String> {
    autobackup_lan::history(&directory(&app)?)
        .await
        .map_err(|_| "无法读取接收记录。".into())
}

#[tauri::command]
pub async fn lan_send(app: AppHandle, link: String) -> Result<(), String> {
    let url = invite_url(&link).ok_or("请输入接收设备生成的 AutoBackup 局域网链接。")?;
    app.opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(|_| "无法打开系统浏览器。".into())
}

#[tauri::command]
pub async fn lan_image_preview(app: AppHandle, id: String) -> Result<tauri::ipc::Response, String> {
    autobackup_lan::image_preview(&directory(&app)?, &id)
        .await
        .map(tauri::ipc::Response::new)
        .map_err(|_| "图片暂不可预览，请检查文件格式、大小和完整性。".into())
}

#[tauri::command]
pub async fn lan_download(app: AppHandle, id: String) -> Result<String, String> {
    let (source, record) = autobackup_lan::received_file(&directory(&app)?, &id)
        .await
        .map_err(|_| "接收文件已丢失或不完整，请重新接收。")?;
    #[cfg(target_os = "android")]
    {
        // This native command copies into MediaStore without opening a WebView.
        let result: serde_json::Value = tauri_plugin_autobackup_permissions::handle(&app)
            .run_mobile_plugin_async("saveBrowserDownload", serde_json::json!({
                "path": source, "name": record.name
            }))
            .await
            .map_err(|_| "无法保存到下载目录，请检查剩余空间。")?;
        result["location"].as_str().map(str::to_owned).ok_or_else(|| "无法读取保存位置。".into())
    }
    #[cfg(not(target_os = "android"))]
    {
        #[cfg(target_os = "ios")]
        let destination = app.path().document_dir().map(|p| p.join("Downloads"));
        #[cfg(not(target_os = "ios"))]
        let destination = app.path().download_dir();
        let destination = destination.map_err(|_| "无法定位下载目录。")?;
        tauri::async_runtime::spawn_blocking(move || {
            export_copy(&source, &destination, &record.name, record.bytes)
        }).await.map_err(|_| "下载中断。")?
          .map(|path| path.display().to_string())
          .map_err(|_| "无法保存到下载目录，请检查权限和剩余空间。".into())
    }
}

#[cfg(not(target_os = "android"))]
fn export_copy(source: &std::path::Path, directory: &std::path::Path, name: &str, size: u64)
    -> std::io::Result<PathBuf>
{
    use std::io::{self, ErrorKind};
    std::fs::create_dir_all(directory)?;
    let mut temp = tempfile::NamedTempFile::new_in(directory)?;
    if io::copy(&mut std::fs::File::open(source)?, temp.as_file_mut())? != size {
        return Err(ErrorKind::InvalidData.into());
    }
    temp.as_file().sync_all()?;
    for index in 0..1000 {
        let path = if index == 0 { directory.join(name) } else { directory.join(format!("{index}-{name}")) };
        match temp.persist_noclobber(&path) {
            Ok(_) => return Ok(path),
            Err(e) if e.error.kind() == ErrorKind::AlreadyExists => temp = e.file,
            Err(e) => return Err(e.error),
        }
    }
    Err(ErrorKind::AlreadyExists.into())
}

#[cfg(all(test, not(target_os = "android")))]
#[test]
fn downloads_preserve_history_and_existing_files() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("data");
    let folder = root.path().join("Downloads");
    std::fs::write(&source, b"one").unwrap();
    let first = export_copy(&source, &folder, "资料.txt", 3).unwrap();
    let second = export_copy(&source, &folder, "资料.txt", 3).unwrap();
    assert_ne!(first, second);
    assert_eq!(std::fs::read(first).unwrap(), b"one");
    assert_eq!(std::fs::read(second).unwrap(), std::fs::read(&source).unwrap());
    assert!(export_copy(&source, &folder, "bad", 4).is_err());
    assert!(!folder.join("bad").exists());
}
