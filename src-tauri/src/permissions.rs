#[tauri::command]
pub async fn backup_permissions(
    app: tauri::AppHandle,
    action: String,
) -> Result<Option<serde_json::Value>, String> {
    #[cfg(mobile)]
    {
        let command = match action.as_str() {
            "status" => "status",
            "request_media" => "requestMedia",
            "open_settings" => "openSettings",
            #[cfg(target_os = "android")]
            "request_background" => "requestBackground",
            #[cfg(target_os = "android")]
            "request_notifications" => "requestNotifications",
            #[cfg(target_os = "android")]
            "request_overlay" => "requestOverlay",
            #[cfg(target_os = "android")]
            "request_all_files" => "requestAllFiles",
            _ => return Err("未知的权限操作。".into()),
        };
        tauri_plugin_autobackup_permissions::handle(&app)
            .run_mobile_plugin_async(command, ())
            .await
            .map(Some)
            .map_err(|_| "无法打开系统权限，请稍后重试。".into())
    }
    #[cfg(not(mobile))]
    {
        let _ = (app, action);
        Ok(None)
    }
}
