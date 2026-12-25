use crate::{log_event, log_store};
use tauri::Manager;

pub(crate) fn directory(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|dir| dir.join("logs"))
        .map_err(|_| "无法访问日志目录".to_owned())
}

#[tauri::command]
pub async fn write_system_log(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    event: String,
    state: String,
    details: Option<log_event::Details>,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("无权访问日志".into());
    }
    log_event::append(
        &directory(&app)?,
        &event,
        &state,
        &details.unwrap_or_default(),
    )
}

#[tauri::command]
pub async fn clear_system_log(
    app: tauri::AppHandle,
    webview: tauri::Webview,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("无权访问日志".into());
    }
    log_store::clear(&directory(&app)?).map_err(|_| "无法清除全部系统日志".to_owned())
}

#[tauri::command]
pub async fn read_system_log(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    offset: u64,
) -> Result<(String, Option<u64>), String> {
    if webview.label() != "main" {
        return Err("无权访问日志".into());
    }
    log_store::page(&directory(&app)?, offset).map_err(|_| "无法读取系统日志".into())
}
