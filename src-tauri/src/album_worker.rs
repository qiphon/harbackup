// WorkManager can start in a fresh process before Tauri has a window.
use crate::{auth_storage::SavedAuth, config_backup::app_directory, file_backup};
use baidu_netdisk::BaiduClient;
use jni::{
    JNIEnv,
    objects::{JObject, JString},
    sys::jstring,
};
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

#[tauri::command]
pub async fn media_backup(
    app: tauri::AppHandle,
    folder: String,
    mode: Option<String>,
) -> Result<Value, String> {
    app_directory(&folder)?;
    tauri_plugin_autobackup_permissions::handle(&app)
        .run_mobile_plugin_async("mediaBackup", json!({"folder": folder, "mode": mode}))
        .await
        .map_err(|e| e.to_string())
}

fn run(input: &str, progress: impl FnMut(u64) -> std::io::Result<()>) -> Option<Value> {
    let job: Value = serde_json::from_str(input).ok()?;
    let result = execute(&job, progress);
    if result.is_none() {
        // Only the private WorkManager entry point supplies this directory.
        if let (Some(root), Some(op)) = (job["logRoot"].as_str(), job["op"].as_str()) {
            crate::log_event::worker_failure(std::path::Path::new(root), op);
        }
    }
    result
}

fn execute(job: &Value, progress: impl FnMut(u64) -> std::io::Result<()>) -> Option<Value> {
    let directory = app_directory(job["folder"].as_str()?).ok()?;
    match job["op"].as_str()? {
        "renew" | "plan" | "mirror" => crate::cloud_targets::worker(job),
        "refresh" => {
            let mut record: SavedAuth = serde_json::from_str(job["record"].as_str()?).ok()?;
            let token = record.tokens.as_ref()?;
            let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
            if record.expires_at > now + 90 {
                return Some(json!({}));
            }
            if token.refresh_token.is_empty() {
                return None;
            }
            let renewed = BaiduClient::new()
                .ok()?
                .refresh(&record.app, &token.refresh_token)
                .ok()?;
            record.expires_at = now.saturating_add(renewed.expires_in);
            record.tokens = Some(renewed);
            Some(json!({"record": serde_json::to_string(&record).ok()?}))
        }
        "list" => {
            let start = usize::try_from(job["offset"].as_u64()?).ok()?;
            let (items, more) = BaiduClient::new()
                .ok()?
                .list_for_upload(job["token"].as_str()?, &directory, start)
                .ok()?;
            let names: Vec<_> = items
                .iter()
                .map(|item| file_backup::display_name(&item.path))
                .collect();
            Some(json!({"names": names, "more": more}))
        }
        "name" => Some(json!({"name": file_backup::stored_name(job["name"].as_str()?)})),
        "upload" => {
            let name = file_backup::stored_name(job["name"].as_str()?);
            let remote = uuid::Uuid::parse_str(job["remote"].as_str()?).ok()?;
            let path = format!("{directory}/autobackup-file-{remote}-{name}");
            crate::android_upload::upload(
                job["token"].as_str()?,
                &path,
                std::path::Path::new(job["path"].as_str()?),
                Some(std::path::Path::new(job["checkpoint"].as_str()?)),
                progress,
            )
            .ok()?;
            Some(json!({"ok": true}))
        }
        _ => None,
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_qiphon_autobackup_permissions_AlbumWorker_transfer(
    mut env: JNIEnv<'_>,
    worker: JObject<'_>,
    input: JString<'_>,
) -> jstring {
    let value = env
        .get_string(&input)
        .ok()
        .map(String::from)
        .and_then(|s| {
            run(&s, |bytes| {
                let keep_going = env
                    .call_method(
                        &worker,
                        "onUploadProgress",
                        "(J)Z",
                        &[jni::objects::JValue::Long(bytes as i64)],
                    )
                    .and_then(|v| v.z());
                if matches!(keep_going, Ok(true)) {
                    Ok(())
                } else {
                    Err(std::io::Error::other("backup stopped"))
                }
            })
        })
        .unwrap_or(Value::Null);
    env.new_string(value.to_string())
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}
