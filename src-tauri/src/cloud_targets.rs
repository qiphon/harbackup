use backup_storage::{
    UploadDriver,
    catalog::Catalog,
    cloud::{Target, microsoft},
};
use serde_json::{Value, json};
use tauri::AppHandle;

#[tauri::command]
pub async fn cloud_targets(app: AppHandle, mut request: Value) -> Result<Value, String> {
    let action = request["action"].as_str().unwrap_or_default().to_string();
    if (action == "start" || action == "finish") && request["provider"] == "baidu" {
        let oauth = crate::auth_storage::load(&app)
            .await?
            .ok_or("请先连接百度")?
            .app
            .with_directory_auth(false);
        let code = request["code"].clone();
        let start = action == "start";
        let reply = tauri::async_runtime::spawn_blocking(move || -> Option<Value> {
            let client = baidu_netdisk::BaiduClient::new().ok()?;
            if start {
                let device = client.start_device_auth(&oauth).ok()?;
                return Some(
                    json!({"pin":device.user_code,"code":serde_json::to_string(&device).ok()?}),
                );
            }
            let device = serde_json::from_str(code.as_str()?).ok()?;
            let tokens = client.poll_device_auth(&oauth, &device).ok()?;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .ok()?
                .as_secs();
            let record = crate::auth_storage::SavedAuth {
                app: oauth,
                expires_at: now.saturating_add(tokens.expires_in),
                tokens: Some(tokens),
            };
            Some(json!(serde_json::to_string(&record).ok()?))
        })
        .await
        .map_err(|_| "授权中断")?
        .ok_or("请完成百度授权后重试")?;
        if start {
            return Ok(reply);
        }
        request["user"] = json!("baidu");
        request["secret"] = reply;
        request["action"] = json!("add");
        request.as_object_mut().unwrap().remove("code");
    } else if action == "start" || action == "finish" {
        let user = request["user"].as_str().unwrap_or_default().to_owned();
        let code = request["code"].as_str().unwrap_or_default().to_owned();
        let start = action == "start";
        let reply = tauri::async_runtime::spawn_blocking(move || microsoft(&action, &user, &code))
            .await
            .map_err(|_| "授权中断")?
            .map_err(|_| "请确认已完成 Microsoft 授权，稍后重试")?;
        if start {
            return Ok(json!({"code":reply["device_code"],"pin":reply["user_code"]}));
        }
        request["secret"] = reply["refresh_token"].clone();
        request["action"] = json!("add");
        request["provider"] = json!("onedrive");
        request.as_object_mut().unwrap().remove("code");
    }
    if request["action"] == "add" {
        request["id"] = json!(uuid::Uuid::new_v4().to_string());
        let target: Target = serde_json::from_value(request.clone()).map_err(|_| "缺少账号信息")?;
        target
            .validate()
            .map_err(|_| "请检查账号、HTTPS 地址和目录")?;
    }
    tauri_plugin_autobackup_permissions::handle(&app)
        .run_mobile_plugin_async("cloudTargets", json!({"value":request.to_string()}))
        .await
        .map_err(|_| "无法更新安全存储".to_owned())
}

pub fn worker(job: &Value) -> Option<Value> {
    let target: Target = serde_json::from_value(job["target"].clone()).ok()?;
    target.validate().ok()?;
    if job["op"] == "renew" {
        let tokens = microsoft("renew", &target.user, &target.secret).ok()?;
        return Some(json!({"access":tokens["access_token"],"refresh":tokens["refresh_token"]}));
    }
    let mut db = Catalog::open(job["db"].as_str()?).ok()?;
    let task = db
        .plan(&target, job["asset"].as_str()?, job["version"].as_str()?)
        .ok()?;
    if job["op"] == "plan" || task.is_none() {
        return Some(json!({"pending":task.is_some()}));
    }
    let id = task?;
    let name = crate::file_backup::stored_name(job["name"].as_str()?);
    let path = format!("autobackup-{}-{id}-{name}", target.id);
    target
        .upload(&path, std::fs::File::open(job["path"].as_str()?).ok()?)
        .ok()?;
    db.complete(id).ok()?;
    Some(json!({"ok":true}))
}
