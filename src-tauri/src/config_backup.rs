#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backup_only_serializes_supported_preferences() {
        let content = configuration("device_code", Some("手机".into()), None, None, vec![], None).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&content).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "schema_version": 1,
                "authorization_mode": "device_code",
                "lan_display_name": "手机"
            })
        );
    }

    #[test]
    fn history_is_included_without_bookmarks_or_local_resume_flags() {
        let devices = vec![known_devices::Known{name:"Mac".into(),ip:"192.168.1.4".parse().unwrap()}];
        let body = configuration("device_code",None,None,None,devices, None).unwrap();
        let data:serde_json::Value=serde_json::from_slice(&body).unwrap();
        assert_eq!(data["lan_devices"],serde_json::json!([{"name":"Mac","ip":"192.168.1.4"}]));
        assert!(data.get("resume").is_none());
    }

    #[test]
    fn manual_backup_keeps_bookmark_title_and_address() {
        let item = crate::browser::Bookmark {
            category: "工作".into(),
            title: "我的文档".to_owned(),
            url: "https://example.org/docs".to_owned(),
        };
        let body = configuration("device_code", None, Some(vec![item]), None, vec![], None).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["bookmarks"][0]["category"], "工作");
        assert_eq!(value["bookmarks"][0]["title"], "我的文档");
        assert_eq!(value["bookmarks"][0]["url"], "https://example.org/docs");
        assert!(value.get("homepage").is_none());
        assert!(read_configuration(&body).unwrap()["homepage"].is_null());
    }

    #[test]
    fn homepage_is_independent_of_bookmarks_and_preserves_the_full_url() {
        for items in [None, Some(vec![])] {
            let version = if items.is_some() { 2 } else { 1 };
            let homepage = "https://example.org/start?q=1#section";
            let body = configuration("device_code", None, items, Some(homepage.into()), vec![], None).unwrap();
            let data: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(data["schema_version"], version);
            assert_eq!(data.get("bookmarks").is_some(), version == 2);
            assert_eq!(read_configuration(&body).unwrap()["homepage"], homepage);
        }
        let old = read_configuration(br#"{"schema_version":1,"lan_display_name":"old"}"#).unwrap();
        assert_eq!(old["lan_display_name"], "old");
        assert!(old["homepage"].is_null());
    }

    #[test]
    fn homepage_is_checked_before_upload_and_when_reading_untrusted_backups() {
        let base = "http://example.org/";
        let limit = format!("{base}{}", "a".repeat(4096 - base.len()));
        assert!(validate_homepage(Some(&limit)).is_ok());
        for bad in [
            "",
            "example.org",
            "https:example.org",
            "https:///example.org",
            "http://./",
            "javascript:alert(1)",
            "https://a:b@example.org",
            "http://ipc.localhost./",
            "http://localhost:1420/",
            "http://[::1]:1420/",
            "https://example.org/a b",
            "https://example.org/\u{0}",
            r"https://example.org\path",
            &format!("{limit}x"),
        ] {
            assert!(configuration("device_code", None, None, Some(bad.into()), vec![], None).is_err());
            let data = serde_json::json!({"schema_version": 2, "homepage": bad});
            assert!(read_configuration(data.to_string().as_bytes()).is_err());
        }
        assert!(read_configuration(br#"{"schema_version":1,"homepage":false}"#).is_err());
    }

    #[test]
    fn homepage_is_independent_of_bookmarks() {
        let homepage = "https://example.org/start?q=1";
        let body = configuration("device_code", None, None, Some(homepage.into()), vec![], None).unwrap();
        let data: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(data["homepage"], homepage);
        assert!(data.get("bookmarks").is_none());
        assert!(validate_homepage(data["homepage"].as_str()).is_ok());
        assert!(validate_homepage(None).is_ok());
        for bad in ["javascript:alert(1)", "https://a:b@example.org", "http://ipc.localhost/"] {
            assert!(validate_homepage(Some(bad)).is_err());
        }
    }

    #[test]
    fn browser_preferences_round_trip_and_reject_invalid_styles() {
        let mut settings = BrowserPreferences {
            mode: "custom".into(), custom: "Example/1.0".into(),
            color: "#abcdef".into(), size: 64,
        };
        settings.validate().unwrap();
        let bytes = configuration("device_code", None, None, None, vec![], Some(settings)).unwrap();
        let data: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        settings = serde_json::from_value(data["browser"].clone()).unwrap();
        assert_eq!(settings.custom, "Example/1.0");
        assert_eq!(settings.color, "#abcdef");
        assert_eq!(settings.size, 64);
        settings.size = 0;
        assert!(settings.validate().is_err());
        settings.size = 58;
        settings.color = "#bad!".into();
        assert!(settings.validate().is_err());
    }

    #[test]
    fn backup_path_stays_inside_the_named_application_directory() {
        let id = Uuid::nil();
        assert_eq!(
            backup_path(" 相册备份 ", id).unwrap(),
            "/apps/相册备份/autobackup-config-00000000-0000-0000-0000-000000000000.json"
        );
        assert_eq!(
            backup_path(" autobackup/aaa/家庭 照片 ", id).unwrap(),
            "/apps/autobackup/aaa/家庭 照片/autobackup-config-00000000-0000-0000-0000-000000000000.json"
        );
        assert_eq!(app_directory("autobackup/aaa").unwrap(), "/apps/autobackup/aaa");
        for invalid in [
            "", ".", "..", "../other", "one/../other", "one/.", "one//two", "one/",
            "/apps/one", "/one", "one/ /two", "one\\two", "one/a\nb", "one/bad:name",
        ] {
            assert!(backup_path(invalid, id).is_err());
        }
    }
}

use crate::{baidu_auth::AuthSession, lan_sharing, known_devices};
use baidu_netdisk::BaiduClient;
use serde::Serialize;
use std::io::Cursor;
use tauri::{AppHandle, State};
use uuid::Uuid;

#[derive(Default)]
pub struct ConfigUpload(tokio::sync::Mutex<()>);

#[derive(Serialize, serde::Deserialize)]
pub struct BrowserPreferences {
    mode: String,
    custom: String,
    color: String,
    size: u8,
}

impl BrowserPreferences {
    fn validate(&self) -> Result<(), String> {
        if !matches!(self.mode.as_str(), "system" | "mobile" | "desktop" | "custom")
            || (self.mode == "custom" && self.custom.trim().is_empty())
            || self.custom.len() > 512 || !self.custom.bytes().all(|b| (32..=126).contains(&b))
            || !crate::browser::valid_dot(&self.color, self.size)
        {
            return Err("无效的浏览器设置。".into());
        }
        Ok(())
    }
}

#[derive(Serialize)]
struct Preferences {
    schema_version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    browser: Option<BrowserPreferences>,
    authorization_mode: &'static str,
    lan_display_name: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    lan_devices: Vec<known_devices::Known>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bookmarks: Option<Vec<crate::browser::Bookmark>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    homepage: Option<String>,
}

fn validate_homepage(value: Option<&str>) -> Result<(), String> {
    let Some(raw) = value else { return Ok(()) };
    if raw.len() > 4096
        || raw.contains(|c: char| c.is_whitespace() || c.is_control() || c == '\\')
        || !url::Url::parse(raw).is_ok_and(|url| {
            crate::browser_download::allowed_url(&url)
                && url.as_str().len() <= 4096
                && raw.split_once("://").is_some_and(|(scheme, rest)| {
                    scheme.eq_ignore_ascii_case(url.scheme()) && !rest.starts_with('/')
                })
                && url
                    .host_str()
                    .is_some_and(|host| !host.trim_end_matches('.').is_empty())
        })
    {
        return Err("浏览器首页网址无效。".into());
    }
    Ok(())
}

fn configuration(
    mode: &'static str,
    name: Option<String>,
    bookmarks: Option<Vec<crate::browser::Bookmark>>,
    homepage: Option<String>,
    lan_devices: Vec<known_devices::Known>,
    browser: Option<BrowserPreferences>,
) -> Result<Vec<u8>, String> {
    validate_homepage(homepage.as_deref())?;
    serde_json::to_vec_pretty(&Preferences {
        browser,
        schema_version: if bookmarks.is_some() { 2 } else { 1 },
        bookmarks,
        homepage,
        authorization_mode: mode,
        lan_display_name: name,
        lan_devices,
    })
    .map_err(|_| "无法生成配置备份。".into())
}

pub(crate) fn app_directory(folder: &str) -> Result<String, String> {
    baidu_netdisk::backup_directory(folder)
        .map_err(|_| "请输入有效的网盘备份目录，例如 autobackup/aaa，无需填写 /apps/。".to_owned())
}

fn backup_path(folder: &str, id: Uuid) -> Result<String, String> {
    Ok(format!(
        "{}/autobackup-config-{id}.json",
        app_directory(folder)?
    ))
}

#[tauri::command]
pub async fn backup_configuration(
    app: AppHandle,
    auth: State<'_, AuthSession>,
    upload: State<'_, ConfigUpload>,
    folder: String,
    bookmarks: Option<Vec<crate::browser::Bookmark>>,
    homepage: Option<String>,
    browser: Option<BrowserPreferences>,
) -> Result<String, String> {
    if let Some(settings) = &browser { settings.validate()?; }
    let path = backup_path(&folder, Uuid::new_v4())?;
    let _guard = upload.0.try_lock().map_err(|_| "配置备份正在上传。")?;
    let (tokens, mode) = auth.config_backup_credentials(&app).await?;
    let name = lan_sharing::saved_name(&app)?;
    crate::browser::validate_bookmarks(bookmarks.as_deref().unwrap_or_default())?;
    let content = configuration(mode, name, bookmarks, homepage, known_devices::saved(&app)?, browser)?;
    tauri::async_runtime::spawn_blocking(move || {
        let client = BaiduClient::new().map_err(|error| error.to_string())?;
        if folder.contains('/') {
            client.ensure_backup_directory(&tokens.access_token, &folder)
                .map_err(|error| format!("无法准备网盘备份目录，请检查目录名和网盘授权（{error}）。"))?;
        }
        client
            .upload(
                &tokens.access_token,
                &path,
                &mut Cursor::new(content),
                4 * 1024 * 1024,
            )
            .map(|file| file.path)
            .map_err(|error| format!("配置上传失败。请检查备份目录和网盘授权（{error}）。"))
    })
    .await
    .map_err(|_| "配置备份任务中断，请重试。")?
}

pub(crate) fn is_config(path: &str) -> bool {
    path.rsplit('/')
        .next()
        .and_then(|s| s.strip_prefix("autobackup-config-"))
        .and_then(|s| s.strip_suffix(".json"))
        .is_some_and(|s| Uuid::parse_str(s).is_ok())
}

#[derive(Default)]
struct ConfigBytes(Vec<u8>);
impl std::io::Write for ConfigBytes {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if self.0.len() + bytes.len() > 4 * 1024 * 1024 {
            return Err(std::io::Error::other("配置超过 4 MiB"));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tauri::command]
pub async fn read_cloud_config(
    app: AppHandle,
    auth: State<'_, AuthSession>,
    folder: String,
    id: String,
) -> Result<serde_json::Value, String> {
    let directory = app_directory(&folder)?;
    let id = id.parse::<u64>().map_err(|_| "无效的配置编号")?;
    let (tokens, _) = auth.config_backup_credentials(&app).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut bytes = ConfigBytes::default();
        let path = BaiduClient::new()
            .and_then(|client| {
                client.download_file_backup(&tokens.access_token, &directory, id, &mut bytes)
            })
            .map_err(|_| "下载配置失败，请检查网盘授权、文件大小或网络。")?;
        if !is_config(&path) {
            return Err("请选择应用配置备份。".to_owned());
        }
        read_configuration(&bytes.0)
    })
    .await
    .map_err(|_| "读取云端配置中断。".to_owned())?
}

fn read_configuration(bytes: &[u8]) -> Result<serde_json::Value, String> {
    let data: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|_| "无法解析配置文件。")?;
    if !matches!(data["schema_version"].as_u64(), Some(1 | 2)) {
        return Err("不支持的配置版本。".to_owned());
    }
    let name = data["lan_display_name"].as_str();
    if name.is_some_and(|s| !autobackup_lan::sharing::valid_name(s)) {
        return Err("无效的局域网名称。".to_owned());
    }
    let homepage = match &data["homepage"] {
        serde_json::Value::Null => None,
        serde_json::Value::String(value) => Some(value.as_str()),
        _ => return Err("首页格式异常。".into()),
    };
    validate_homepage(homepage)?;
    let devices: Vec<known_devices::Known> = serde_json::from_value(
        data.get("lan_devices").cloned().unwrap_or_else(|| serde_json::json!([]))
    ).map_err(|_| "设备列表无效")?;
    known_devices::validate(&devices)?;
    let browser: Option<BrowserPreferences> = serde_json::from_value(data["browser"].clone())
        .map_err(|_| "浏览器配置格式异常。")?;
    if let Some(settings) = &browser { settings.validate()?; }
    let items: Option<Vec<crate::browser::Bookmark>> =
        serde_json::from_value(data["bookmarks"].clone()).map_err(|_| "书签格式异常。")?;
    crate::browser::validate_bookmarks(items.as_deref().unwrap_or_default())?;
    Ok(serde_json::json!({"lan_devices":devices,"lan_display_name":name,"bookmarks":items,"homepage":homepage,"browser":browser}))
}

#[tauri::command]
pub fn restore_cloud_name(app: AppHandle, name: String) -> Result<(), String> {
    lan_sharing::restore_name(&app, Some(&name))
}
