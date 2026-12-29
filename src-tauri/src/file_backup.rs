use crate::{baidu_auth::AuthSession, config_backup::app_directory};
use baidu_netdisk::{BaiduClient, Error};
use serde::Serialize;
use tauri::{AppHandle, State};

#[derive(Serialize)]
pub struct BackupFile {
    config: bool,
    id: String,
    name: String,
    size: u64,
}

#[derive(Serialize)]
pub struct BackupPage {
    files: Vec<BackupFile>,
    names: Vec<String>,
    has_more: bool,
}

pub(crate) fn stored_name(name: &str) -> String {
    let name: String = name
        .chars()
        .map(|ch| {
            if ch.is_control() || "/\\:*?\"<>|".contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let name: String = name
        .char_indices()
        .take_while(|(index, _)| *index < 180)
        .map(|(_, ch)| ch)
        .collect();
    name.trim_matches([' ', '.']).to_owned()
}

pub(crate) fn display_name(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or("file");
    name.strip_prefix("autobackup-file-")
        .and_then(|rest| rest.split_at_checked(37))
        .and_then(|(prefix, original)| {
            uuid::Uuid::parse_str(prefix.strip_suffix('-')?).ok()?;
            Some(original)
        })
        .unwrap_or(name)
        .to_owned()
}

#[tauri::command]
pub async fn list_file_backups(
    app: AppHandle,
    auth: State<'_, AuthSession>,
    folder: String,
    offset: usize,
    for_upload: Option<bool>,
) -> Result<BackupPage, String> {
    let directory = app_directory(&folder)?;
    let (tokens, _) = auth.config_backup_credentials(&app).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let client = BaiduClient::new()?;
        let (files, has_more) = if for_upload.unwrap_or(false) {
            client.list_for_upload(&tokens.access_token, &directory, offset)?
        } else {
            client.list_file_backups(&tokens.access_token, &directory, offset)?
        };
        let names = files.iter().filter_map(|file| {
            let name = file.path.rsplit('/').next()?;
            (!name.starts_with("autobackup-config-")).then(|| display_name(&file.path))
        }).collect();
        let files = files
            .into_iter()
            .filter(|file| {
                file.path.rsplit('/').next().is_some_and(|name| {
                    name.starts_with("autobackup-file-") || name.starts_with("autobackup-config-")
                })
            })
            .map(|file| BackupFile {
                config: crate::config_backup::is_config(&file.path),
                id: file.fs_id.to_string(),
                name: display_name(&file.path),
                size: file.size,
            })
            .collect();
        Ok::<_, Error>(BackupPage { files, names, has_more })
    })
    .await
    .map_err(|_| "读取网盘备份任务中断。".to_owned())?
    .map_err(|error| format!("无法读取网盘备份（{error}）。"))
}

#[cfg(any(target_os = "android", target_os = "macos"))]
pub(crate) fn transfer_open(
    token: &str,
    path: &str,
    source: std::fs::File,
) -> Result<(), backup_storage::StorageError> {
    backup_storage::connect(backup_storage::BAIDU, token)?.upload(path, source)
}

#[cfg(target_os = "android")]
pub mod android {
    use super::*;
    use serde::{Deserialize, de::DeserializeOwned};
    use std::{fs::File, path::PathBuf};
    use tauri::Manager;
    use uuid::Uuid;

    struct TemporaryFile(PathBuf);

    impl Drop for TemporaryFile {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    async fn native<T: DeserializeOwned>(
        app: &AppHandle,
        command: &str,
        payload: impl Serialize,
    ) -> Result<T, String> {
        tauri_plugin_autobackup_permissions::handle(app)
            .run_mobile_plugin_async(command, payload)
            .await
            .map_err(|error| error.to_string())
    }

    #[tauri::command]
    pub async fn select_backup_sources(
        app: AppHandle,
        mode: String,
        append: Option<bool>,
    ) -> Result<serde_json::Value, String> {
        let mut selection: serde_json::Value = native(
            &app,
            "selectBackupSources",
            serde_json::json!({ "mode": mode, "append": append.unwrap_or(false) }),
        )
        .await?;
        if let Some(items) = selection.get_mut("items").and_then(|v| v.as_array_mut()) {
            for item in items {
                if let Some(name) = item.get("name").and_then(|v| v.as_str()) {
                    let key = stored_name(name);
                    if key != name {
                        item["storedName"] = key.into();
                    }
                }
            }
        }
        selection["nativeBatch"] = true.into();
        Ok(selection)
    }

    #[derive(Deserialize)]
    struct Staged {
        path: PathBuf,
    }

    #[derive(Deserialize)]
    pub struct Source {
        #[serde(default)]
        selection: Option<String>,
        index: usize,
        name: String,
    }

    async fn send_one(
        app: &AppHandle, auth: &AuthSession, directory: &str, item: &Source,
        job: std::sync::Arc<crate::android_transfer::Transfer>,
    ) -> Result<(), String> {
        let (tokens, _) = auth.config_backup_credentials(app).await?;
        let staged: Staged = native(
            app, "stageBackupSource", serde_json::json!({ "index": item.index, "job": job.id, "selection": item.selection }),
        ).await?;
        let staged = TemporaryFile(staged.path);
        let path = format!("{directory}/autobackup-file-{}-{}", Uuid::new_v4(), stored_name(&item.name));
        tauri::async_runtime::spawn_blocking(move || {
            crate::android_upload::upload(&tokens.access_token, &path, &staged.0, None, |n| {
                job.check()?;
                job.add(n);
                Ok(())
            })
        }).await.map_err(|_| "文件上传任务中断。".to_owned())?
          .map_err(|error| format!("上传失败（{error}）。"))
    }

    #[tauri::command]
    pub async fn upload_backup_file(
        app: AppHandle, auth: State<'_, AuthSession>, folder: String, index: usize, name: String,
    ) -> Result<(), String> {
        let directory = app_directory(&folder)?;
        let job = crate::android_transfer::Transfer::begin(&app, "manual", Default::default(), 1).await?;
        send_one(&app, &auth, &directory, &Source { index, name, selection: None }, job).await
    }

    // The whole selection is submitted before the screen can sleep. Sending
    // progress to the view is best-effort, never a prerequisite for the next file.
    #[tauri::command]
    pub async fn upload_backup_batch(
        app: AppHandle, auth: State<'_, AuthSession>, folder: String,
        items: Vec<Source>, updates: tauri::ipc::Channel<serde_json::Value>,
    ) -> Result<serde_json::Value, String> {
        let directory = app_directory(&folder)?;
        let job = crate::android_transfer::Transfer::begin(&app, "manual", Default::default(), items.len() as u64).await?;
        let (tokens, _) = auth.config_backup_credentials(&app).await?;
        let _ = updates.send(serde_json::json!({"id":job.id, "done":0, "name":""}));
        let listing = job.clone();
        let list_directory = directory.clone();
        let mut known = tauri::async_runtime::spawn_blocking(move || {
            let mut known = std::collections::HashSet::new();
            let client = BaiduClient::new()?;
            for offset in (0..).step_by(100) {
                listing.check()?;
                let (files, more) = client.list_for_upload(&tokens.access_token, &list_directory, offset)?;
                for file in files {
                    if !file.path.rsplit('/').next().unwrap_or("").starts_with("autobackup-config-") {
                        known.insert(display_name(&file.path));
                    }
                }
                if !more { break; }
            }
            Ok::<_, Error>(known)
        }).await.map_err(|_| "读取备份目录中断。")?
          .map_err(|_| if job.stopped() { "已停止备份。" } else { "无法核对网盘文件名，已暂停本批上传。请重试。" })?;
        let mut failed = Vec::new();
        let mut skipped = 0;
        let mut saved = 0;
        for (done, item) in items.iter().enumerate() {
            if job.stopped() { break; }
            let _ = updates.send(serde_json::json!({"id":job.id, "done": done, "name": item.name}));
            let key = stored_name(&item.name);
            if known.contains(&key) {
                skipped += 1;
            } else if let Err(message) = send_one(&app, &auth, &directory, item, job.clone()).await {
                if job.stopped() { break; }
                failed.push(serde_json::json!({"index": item.index, "message": message}));
            } else {
                saved += 1;
                known.insert(key);
            }
            job.finish_file();
        }
        Ok(serde_json::json!({"saved":saved, "skipped":skipped, "failed":failed, "stopped":job.stopped()}))
    }

    #[derive(Deserialize)]
    struct Saved {
        saved: bool,
    }

    #[tauri::command]
    pub async fn download_backup_file(
        app: AppHandle,
        auth: State<'_, AuthSession>,
        folder: String,
        id: String,
    ) -> Result<bool, String> {
        let directory = app_directory(&folder)?;
        let id = id.parse::<u64>().map_err(|_| "无效的网盘文件编号。")?;
        let (tokens, _) = auth.config_backup_credentials(&app).await?;
        let cache = app
            .path()
            .app_cache_dir()
            .map_err(|_| "无法打开应用缓存目录。")?;
        let (staged, name) = tauri::async_runtime::spawn_blocking(move || {
            std::fs::create_dir_all(&cache)?;
            let staged =
                TemporaryFile(cache.join(format!("backup-download-{}.tmp", Uuid::new_v4())));
            let mut output = File::options()
                .write(true)
                .create_new(true)
                .open(&staged.0)?;
            let client = BaiduClient::new()?;
            let path =
                client.download_file_backup(&tokens.access_token, &directory, id, &mut output)?;
            Ok::<_, Error>((staged, display_name(&path)))
        })
        .await
        .map_err(|_| "文件下载任务中断。".to_owned())?
        .map_err(|error| format!("下载失败（{error}）。"))?;
        let saved: Saved = native(
            &app,
            "saveBackupDownload",
            serde_json::json!({ "path": staged.0, "name": name }),
        )
        .await?;
        Ok(saved.saved)
    }
}

#[cfg(test)]
mod tests {
    use super::{display_name, stored_name};

    #[test]
    fn comparison_uses_the_same_name_as_upload() {
        assert_eq!(stored_name(" 旅行:1.jpg "), "旅行_1.jpg");
        assert_eq!(stored_name(&"图".repeat(80)), "图".repeat(60));
    }

    #[test]
    fn restores_only_generated_backup_names() {
        let path = "/apps/backup/autobackup-file-00000000-0000-0000-0000-000000000000-旅行-1.mp4";
        assert_eq!(display_name(path), "旅行-1.mp4");
        for name in ["普通文件", "autobackup-config-abc.json", "autobackup-file-invalid-name"] {
            assert_eq!(display_name(name), name);
        }
    }
}
