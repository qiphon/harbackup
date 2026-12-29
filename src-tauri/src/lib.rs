#[cfg(target_os = "android")]
mod album_worker;
#[cfg(target_os = "android")]
mod android_transfer;
#[cfg(target_os = "android")]
mod android_upload;
#[cfg(target_os = "android")]
mod android_lan;
#[cfg(target_os = "android")]
mod cloud_targets;
mod auth_storage;
mod baidu_auth;
mod browser;
mod browser_download;
mod bt_engine;
mod bt;
mod config_backup;
mod cast;
mod camera;
#[cfg(desktop)]
mod pointer;
#[cfg(desktop)]
mod clip_sync;
mod drive;
mod file_backup;
mod lan;
mod lan_sharing;
mod lan_library;
mod input;
#[cfg(desktop)]
mod input_desktop;
#[cfg(desktop)]
mod input_edge;
mod known_devices;
#[cfg(any(target_os = "macos", all(test, target_os = "linux")))]
mod mac_folder;
mod permissions;
mod update;
mod log_store;
mod log_event;
mod system_log;
#[cfg(windows)]
mod windows_admin;

#[tauri::command]
fn windows_admin_status() -> Option<bool> {
    #[cfg(windows)]
    return Some(windows_admin::is_admin());
    #[cfg(not(windows))]
    None
}

#[cfg(windows)]
#[tauri::command]
fn restart_as_admin(app: tauri::AppHandle, window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("仅允许从主窗口重启。".into());
    }
    let owner = window.hwnd().map_err(|_| "无法获取主窗口。")?;
    windows_admin::restart(owner.0)?;
    app.exit(0);
    Ok(())
}

#[tauri::command]
async fn television_mode(app: tauri::AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        let result: serde_json::Value = lan_sharing::native(&app, "televisionMode", ()).await?;
        Ok(result["tv"].as_bool().unwrap_or(false))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(false)
    }
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn tv_startup(app: tauri::AppHandle, action: String) -> Result<serde_json::Value, String> {
    lan_sharing::native(&app, "tvStartup", serde_json::json!({ "action": action }))
        .await
        .map_err(|_| "无法读取或修改电视启动设置".to_string())
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn copy_lan_text(app: tauri::AppHandle, text: String) -> Result<(), String> {
    if text.is_empty() || text.len() > 65536 {
        return Err("文字长度无效".into());
    }
    let _: serde_json::Value = lan_sharing::native(&app, "copyLanText", serde_json::json!({ "text": text }))
        .await.map_err(|_| "系统剪贴板不可用")?;
    Ok(())
}

#[tauri::command]
fn supports_file_backup() -> bool {
    cfg!(target_os = "android")
}

#[tauri::command]
fn supports_mac_folder_backup() -> bool {
    cfg!(target_os = "macos")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder.manage(cast::Viewer::default()).manage(pointer::Receiver::default()).manage(pointer::CursorAnchor::default()).manage(clip_sync::Session::default());
    #[cfg(mobile)]
    let builder = builder.plugin(tauri_plugin_autobackup_permissions::init());
    builder
        .plugin(tauri_plugin_opener::init())
        .manage(drive::Preview::default())
        .register_asynchronous_uri_scheme_protocol("drive", drive::protocol)
        .manage(baidu_auth::AuthSession::default())
        .manage(browser::BrowserDownloads::default())
        .manage(bt::Downloads::default())
        .manage(update::Updater::default())
        .manage(config_backup::ConfigUpload::default())
        .manage(lan::Transfer::default())
        .manage(input::Input::default())
        .manage(cast::Cast::default())
        .manage(camera::Preview::default())
        .manage(lan_sharing::Nearby::default())
        .invoke_handler(tauri::generate_handler![
            windows_admin_status,
            #[cfg(windows)]
            restart_as_admin,
            system_log::write_system_log,
            system_log::read_system_log,
            system_log::clear_system_log,
            baidu_auth::baidu_auth_status,
            bt::bt_tasks,
            browser::open_browser,
            browser::browser_bookmarks,
            browser::bookmark_title,
            browser::open_download_folder,
            update::update_info,
            update::check_update,
            update::install_update,
            update::update_progress,
            #[cfg(target_os = "android")]
            update::reset_update,
            #[cfg(target_os = "android")]
            update::finish_update,
            browser::browser_downloads,
            browser::cancel_browser_download,
            browser::retry_browser_download,
            baidu_auth::baidu_start_device_auth,
            baidu_auth::baidu_open_device_page,
            baidu_auth::baidu_poll_device_auth,
            baidu_auth::baidu_reset_auth,
            permissions::backup_permissions,
            config_backup::backup_configuration,
            config_backup::read_cloud_config,
            config_backup::restore_cloud_name,
            supports_file_backup,
            television_mode,
            #[cfg(target_os = "android")]
            tv_startup,
            #[cfg(target_os = "android")]
            copy_lan_text,
            supports_mac_folder_backup,
            #[cfg(target_os = "macos")]
            mac_folder::mac_folder_backup,
            drive::drive_list,
            drive::drive_thumbnail,
            drive::drive_delete,
            drive::drive_download,
            drive::drive_preview,
            #[cfg(target_os = "android")]
            drive::drive_native_video,
            drive::drive_close,
            file_backup::list_file_backups,
            #[cfg(target_os = "android")]
            album_worker::media_backup,
            #[cfg(target_os = "android")]
            cloud_targets::cloud_targets,
            #[cfg(target_os = "android")]
            baidu_auth::local_profile,
            #[cfg(target_os = "android")]
            baidu_auth::profile_history,
            #[cfg(target_os = "android")]
            file_backup::android::select_backup_sources,
            #[cfg(target_os = "android")]
            file_backup::android::upload_backup_file,
            #[cfg(target_os = "android")]
            file_backup::android::upload_backup_batch,
            #[cfg(target_os = "android")]
            android_transfer::stop_manual_backup,
            #[cfg(target_os = "android")]
            file_backup::android::download_backup_file,
            #[cfg(target_os = "android")]
            android_lan::pick_lan_files,
            #[cfg(target_os = "android")]
            android_lan::send_lan_files,
            #[cfg(target_os = "android")]
            android_lan::cancel_lan_files,
            #[cfg(target_os = "android")]
            android_lan::preview_lan_file,
            camera::camera_discover,
            camera::camera_open,
            camera::camera_frame,
            camera::camera_stop,
            lan::lan_start,
            lan::lan_stop,
            lan::lan_status,
            lan::lan_history,
            lan::lan_send,
            lan::lan_image_preview,
            lan::lan_download,
            lan::lan_web_messages,
            lan::lan_web_send,
            lan::lan_web_begin,
            lan::lan_web_append,
            known_devices::lan_resume,
            known_devices::restore_lan_devices,
            known_devices::forget_lan_device,
            known_devices::disable_auto_pair,
            lan_library::lan_library,
            lan_library::library_file_start,
            lan_sharing::library_file_chunk,
            lan_library::library_file_finish,
            lan_library::lan_library_remote,
            lan_library::lan_library_preview,
            lan_library::lan_library_save,
            lan_sharing::browser_room,
            lan_sharing::peer_file_start,
            lan_sharing::peer_file_chunk,
            lan_sharing::peer_file_finish,
            lan_sharing::browser_file_start,
            lan_sharing::browser_file_chunk,
            lan_sharing::browser_file_finish,
            lan_sharing::browser_cast_frame,
            lan_sharing::lan_sharing_start,
            lan_sharing::lan_sharing_stop,
            lan_sharing::lan_sharing_status,
            lan_sharing::lan_answer_pair,
            lan_sharing::lan_sharing_connect,
            lan_sharing::lan_sharing_disconnect,
            #[cfg(any(windows, target_os = "macos"))]
            lan_sharing::remember_lan_input,
            lan_sharing::lan_scan_pair,
            lan_sharing::lan_messages,
            lan_sharing::lan_send_message,
            lan_sharing::lan_sharing_clipboard,
            #[cfg(desktop)]
            input_edge::edge_open,
            #[cfg(desktop)]
            input_edge::edge_cross,
            #[cfg(desktop)]
            input_edge::edge_close,
            input::input_allow,
            input::input_status,
            input::input_revoke,
            input::input_send,
            input::input_settings,
            #[cfg(desktop)]
            cast::open_cast_window,
            #[cfg(desktop)]
            cast::cast_window_peers,
            #[cfg(desktop)]
            clip_sync::clip_start,
            #[cfg(desktop)]
            clip_sync::clip_lease,
            #[cfg(desktop)]
            pointer::mouse_allow,
            #[cfg(desktop)]
            pointer::mouse_lease,
            #[cfg(desktop)]
            pointer::mouse_position,
            #[cfg(target_os = "macos")]
            pointer::mouse_show_error,
            #[cfg(target_os = "macos")]
            pointer::mouse_gesture_access,
            #[cfg(target_os = "macos")]
            pointer::mouse_stream,
            #[cfg(desktop)]
            pointer::mouse_send,
            cast::screen_platform,
            cast::screen_start,
            cast::screen_stop,
            cast::screen_frame,
            cast::screen_read,
            cast::screen_active,
            lan_sharing::lan_sharing_files
        ])
        .run(tauri::generate_context!())
        .expect("failed to run AutoBackup");
}
