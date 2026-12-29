use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    path::PathBuf,
    time::Duration,
};
use tauri::{AppHandle, Manager};

mod actions;

const REPOSITORY: &str = "https://github.com/qiphon/autobackup";
const API: &str = "https://api.github.com/repos/qiphon/autobackup/releases?per_page=5";

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    draft: bool,
    body: Option<String>,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    size: u64,
    digest: Option<String>,
    state: String,
}

#[derive(Serialize, Clone)]
pub struct Update {
    tag: String,
    build: String,
    size: u64,
    name: String,
    #[serde(skip)]
    digest: String,
    #[serde(skip)]
    artifact: Option<u64>,
}

#[derive(Default)]
pub struct Updater(
    tokio::sync::Mutex<Option<Update>>,
    std::sync::Arc<std::sync::atomic::AtomicU64>,
);

fn package() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("android", "aarch64") if option_env!("AUTOBACKUP_PREVIEW") == Some("1") => {
            Some("autobackup-android-arm64-preview.apk")
        }
        ("android", "aarch64") => Some("autobackup-android-arm64-debug.apk"),
        ("windows", "x86_64") => Some("autobackup-windows-x64.exe"),
        ("macos", "x86_64" | "aarch64") => Some("autobackup-macos-universal.app.zip"),
        ("linux", "x86_64") if std::path::Path::new("/etc/debian_version").exists() => {
            Some("autobackup-linux-x64.deb")
        }
        ("linux", "x86_64") if std::path::Path::new("/etc/redhat-release").exists() => {
            Some("autobackup-linux-x64.rpm")
        }
        ("linux", "x86_64") => Some("autobackup-linux-x64.AppImage"),
        _ => None,
    }
}

fn latest(releases: Vec<Release>, package: &str, installed: u64) -> Option<Update> {
    releases
        .into_iter()
        .filter_map(|release| {
            if release.draft
                || !release.tag_name.starts_with('v')
                || !release
                    .tag_name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
            {
                return None;
            }
            #[cfg(target_os = "android")]
            if !release.body.as_deref()?.split_whitespace().any(|word| {
                word.strip_prefix("Android-SHA256=") == option_env!("AUTOBACKUP_SIGNER")
            }) {
                return None;
            }
            let prefix = format!("{REPOSITORY}/actions/runs/");
            let build = release
                .body?
                .split_whitespace()
                .find_map(|word| word.strip_prefix(&prefix)?.parse::<u64>().ok())?;
            if build <= installed {
                return None;
            }
            let asset = release
                .assets
                .into_iter()
                .find(|a| a.name == package && a.state == "uploaded" && a.size > 0)?;
            let digest = asset.digest?.strip_prefix("sha256:")?.to_owned();
            if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            Some((
                build,
                Update {
                    tag: release.tag_name,
                    build: build.to_string(),
                    size: asset.size,
                    name: asset.name,
                    digest,
                    artifact: None,
                },
            ))
        })
        .max_by_key(|(build, _)| *build)
        .map(|(_, update)| update)
}

fn client(timeout: u64) -> Result<Client, String> {
    Client::builder()
        .user_agent("AutoBackup-updater")
        .https_only(true)
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(timeout))
        .build()
        .map_err(|_| "无法启动更新检查。".into())
}

fn request_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        return "连接或读取超时".into();
    }
    if let Some(status) = error.status() {
        return format!("HTTP {}", status.as_u16());
    }
    let mut cause = std::error::Error::source(&error);
    while let Some(err) = cause {
        let reason = err.to_string().to_lowercase();
        if reason.contains("dns") || reason.contains("lookup address") {
            return "DNS 域名解析失败".into();
        }
        if reason.contains("certificate") || reason.contains("tls") {
            return "TLS 或证书验证失败".into();
        }
        cause = err.source();
    }
    "网络连接失败".into()
}

static API_RESUME: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn epoch_seconds() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn retry_delay(status: u16, headers: &reqwest::header::HeaderMap, now: u64) -> Option<u64> {
    let exhausted = headers
        .get("x-ratelimit-remaining")
        .is_some_and(|v| v == "0");
    if status != 429 && !(status == 403 && (exhausted || headers.contains_key("retry-after"))) {
        return None;
    }
    let seconds = |key: &str| headers.get(key)?.to_str().ok()?.parse::<u64>().ok();
    let reset = if exhausted {
        seconds("x-ratelimit-reset")
            .unwrap_or(0)
            .saturating_sub(now)
    } else {
        0
    };
    Some(
        seconds("retry-after")
            .unwrap_or(0)
            .max(reset)
            .clamp(60, 3600),
    )
}

#[test]
fn distinguishes_throttling_from_permission_denial() {
    let mut headers = reqwest::header::HeaderMap::new();
    assert_eq!(retry_delay(403, &headers, 100), None);
    assert_eq!(retry_delay(429, &headers, 100), Some(60));
    headers.insert("retry-after", "120".parse().unwrap());
    assert_eq!(retry_delay(403, &headers, 100), Some(120));
    headers.insert("x-ratelimit-remaining", "0".parse().unwrap());
    headers.insert("x-ratelimit-reset", "500".parse().unwrap());
    assert_eq!(retry_delay(403, &headers, 100), Some(400));
    assert_eq!(retry_delay(200, &headers, 100), None);
}

fn metadata(http: &Client, url: &str) -> Result<Vec<u8>, String> {
    use std::sync::atomic::Ordering::Relaxed;
    let api = url.starts_with("https://api.github.com/");
    if api && API_RESUME.load(Relaxed) > epoch_seconds() {
        return Err("GitHub API 暂时限流".into());
    }
    let response = http.get(url).send().map_err(request_error)?;
    let status = response.status().as_u16();
    if let Some(delay) = retry_delay(status, response.headers(), epoch_seconds()) {
        if api {
            API_RESUME.fetch_max(epoch_seconds() + delay, Relaxed);
        }
        return Err(format!("请求限流 HTTP {status}，请稍后重试"));
    }
    let response = response.error_for_status().map_err(request_error)?;
    let mut bytes = Vec::new();
    response
        .take(2_000_001)
        .read_to_end(&mut bytes)
        .map_err(|_| "读取响应超时或中断".to_string())?;
    if bytes.len() > 2_000_000 {
        return Err("更新信息过大".into());
    }
    Ok(bytes)
}

fn feed_tag(feed: &str) -> Option<&str> {
    let mut tags = feed.split("<entry>").skip(1).filter_map(|entry| {
        let (entry, _) = entry.split_once("</entry>")?;
        entry_tag(entry)
    });
    // Keep the feed's channel and base version, but compare preview numbers numerically.
    let first = tags.next()?;
    let Some((base, number)) = first.rsplit_once("-preview.") else {
        return Some(first);
    };
    let Ok(mut highest) = number.parse::<u64>() else {
        return Some(first);
    };
    let mut newest = first;
    for tag in tags {
        if let Some((version, suffix)) = tag.rsplit_once("-preview.")
            && version == base
            && let Ok(n) = suffix.parse::<u64>()
            && n > highest
        {
            highest = n;
            newest = tag;
        }
    }
    Some(newest)
}

fn entry_tag(entry: &str) -> Option<&str> {
    let prefix = format!("href=\"{REPOSITORY}/releases/tag/");
    let tag = entry.split_once(prefix.as_str())?.1.split_once('"')?.0;
    (tag.starts_with('v')
        && tag
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b)))
    .then_some(tag)
}

fn fallback(http: &Client, package: &str, installed: u64) -> Result<Option<Update>, String> {
    let bytes = metadata(http, &format!("{REPOSITORY}/releases.atom"))?;
    let feed = String::from_utf8_lossy(&bytes);
    let tag = feed_tag(&feed).ok_or("无法识别发布列表")?;
    let url = format!("{REPOSITORY}/releases/download/{tag}/updates.json");
    let release: Release =
        serde_json::from_slice(&metadata(http, &url)?).map_err(|_| "更新清单格式错误")?;
    if release.tag_name != tag {
        return Err("更新清单版本不匹配".into());
    }
    let item = latest(vec![release], package, 0).ok_or("没有可校验的安装包")?;
    Ok((item.build.parse::<u64>().unwrap_or(0) > installed).then_some(item))
}

#[tauri::command]
pub fn update_info(app: AppHandle) -> serde_json::Value {
    let package = package();
    let actions = package.and_then(actions::artifact_name).is_some();
    serde_json::json!({
        "version": app.package_info().version.to_string(),
        "number": option_env!("GITHUB_RUN_NUMBER"),
        "actionsChannel": actions,
        "actionsBranch": actions.then(actions_branch),
        "canReset": cfg!(target_os = "android"),
        "supported": package.is_some()
    })
}

fn actions_branch() -> &'static str {
    match (
        option_env!("GITHUB_REF_TYPE"),
        option_env!("GITHUB_REF_NAME"),
    ) {
        (Some("branch"), Some(name)) if !name.is_empty() => name,
        _ => "work",
    }
}

fn check_actions(http: &Client, package: &str, installed: u64) -> Result<Option<Update>, String> {
    const ROOT: &str = "https://api.github.com/repos/qiphon/autobackup/actions";
    let branch = actions_branch();
    let name = actions::artifact_name(package).ok_or("当前平台不支持 Actions 升级")?;
    let mut url = url::Url::parse(&format!("{ROOT}/workflows/ci.yml/runs"))
        .map_err(|_| "无法生成 Actions 地址")?;
    url.query_pairs_mut()
        .append_pair("branch", branch)
        .append_pair("per_page", "30")
        .append_pair("exclude_pull_requests", "true");
    let primary = || {
        let runs = metadata(http, url.as_str())?;
        let assets = metadata(http, &format!("{ROOT}/artifacts?name={name}&per_page=100"))?;
        actions::select(&runs, &assets, branch, name, installed)
    };
    let choice = primary().or_else(|reason| {
        if API_RESUME.load(std::sync::atomic::Ordering::Relaxed) <= epoch_seconds() {
            return Err(reason);
        }
        actions::web_lookup(
            branch,
            name,
            installed,
            |url| metadata(http, url),
            |id| {
                let response = http
                    .get(actions::artifact_url(id))
                    .header(reqwest::header::RANGE, "bytes=0-0")
                    .header(reqwest::header::ACCEPT_ENCODING, "identity")
                    .send()
                    .map_err(request_error)?
                    .error_for_status()
                    .map_err(request_error)?;
                actions::archive_size(
                    response.status().as_u16(),
                    response
                        .headers()
                        .get(reqwest::header::CONTENT_RANGE)
                        .and_then(|v| v.to_str().ok()),
                    response.content_length(),
                )
            },
        )
        .map_err(|error| format!("{reason}。Actions 网页检查失败：{error}"))
    })?;
    Ok(choice.map(|a| Update {
        tag: format!("Actions #{}", a.number),
        build: a.build.to_string(),
        name: if package.ends_with(".apk") {
            format!("{name}.zip")
        } else {
            package.to_owned()
        },
        size: a.size,
        digest: a.digest,
        artifact: Some(a.id),
    }))
}

#[tauri::command]
pub async fn check_update(
    actions: Option<bool>,
    app: AppHandle,
    state: tauri::State<'_, Updater>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let task = android_progress(&app).await?;
        if task.get("phase").is_some() {
            return Ok(task);
        }
    }
    #[cfg(not(target_os = "android"))]
    let _ = app;
    #[cfg(target_os = "android")]
    if option_env!("AUTOBACKUP_SIGNER").is_none() {
        return Err(
            "当前安装包使用临时签名，无法覆盖升级。请先保留配置，再安装固定签名版。".into(),
        );
    }
    let Some(package) = package() else {
        return Ok(serde_json::Value::Null);
    };
    let mut pending = state.0.lock().await;
    *pending = None;
    let installed = option_env!("GITHUB_RUN_ID")
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let update = tauri::async_runtime::spawn_blocking(move || {
        let http = client(12)?;
        if actions == Some(true) {
            return check_actions(&http, package, installed);
        }
        let primary = metadata(&http, API).and_then(|data| {
            serde_json::from_slice::<Vec<Release>>(&data)
                .map_err(|_| "返回的更新数据格式异常".to_string())
        });
        match primary {
            Ok(releases) => Ok(latest(releases, package, installed)),
            Err(reason) => fallback(&http, package, installed).map_err(|backup| {
                format!("api.github.com：{reason}。GitHub 备用检查：{backup}。请检查 AutoBackup 的 VPN 分流。")
            }),
        }
    })
    .await
    .map_err(|_| "检查更新中断。")??;
    *pending = update.clone();
    Ok(serde_json::json!(update))
}

#[cfg(target_os = "android")]
async fn android_progress(app: &AppHandle) -> Result<serde_json::Value, String> {
    tauri_plugin_autobackup_permissions::handle(app)
        .run_mobile_plugin_async("updateProgress", serde_json::json!({}))
        .await
        .map_err(|_| "无法读取系统下载进度。".to_owned())
}

#[tauri::command]
pub async fn update_progress(
    app: AppHandle,
    state: tauri::State<'_, Updater>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let _ = state;
        android_progress(&app).await
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(serde_json::json!({
            "phase": "running",
            "downloaded": state.1.load(std::sync::atomic::Ordering::Relaxed)
        }))
    }
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn reset_update(app: AppHandle) -> Result<(), String> {
    let _: serde_json::Value = tauri_plugin_autobackup_permissions::handle(&app)
        .run_mobile_plugin_async("resetUpdate", serde_json::json!({}))
        .await
        .map_err(|_| "重置升级失败，请重试。".to_owned())?;
    Ok(())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn finish_update(app: AppHandle) -> Result<String, String> {
    let result: serde_json::Value = tauri_plugin_autobackup_permissions::handle(&app)
        .run_mobile_plugin_async("finishUpdate", serde_json::json!({}))
        .await
        .map_err(|_| "无法启动系统安装器，请检查安装权限。".to_owned())?;
    Ok(result["message"]
        .as_str()
        .unwrap_or("已打开安装器。")
        .to_owned())
}

fn download_url(update: &Update) -> String {
    match update.artifact {
        Some(id) => actions::artifact_url(id),
        None => format!(
            "{REPOSITORY}/releases/download/{}/{}",
            update.tag, update.name
        ),
    }
}

#[cfg(not(target_os = "android"))]
fn fetch(
    update: &Update,
    directory: PathBuf,
    downloaded: &std::sync::atomic::AtomicU64,
) -> Result<PathBuf, String> {
    let url = download_url(update);
    let http = client(3600)?;
    std::fs::create_dir_all(&directory).map_err(|_| "无法创建更新目录。")?;
    let mut temp = tempfile::NamedTempFile::new_in(&directory).map_err(|_| "无法创建更新文件。")?;
    let mut hash = Sha256::new();
    let mut total = 0u64;
    let parallel = baidu_netdisk::parallel_download(
        || http.get(&url),
        update.size,
        None,
        &mut temp,
        |bytes| {
            total += bytes.len() as u64;
            downloaded.store(total, std::sync::atomic::Ordering::Relaxed);
            hash.update(bytes);
        },
    )
    .unwrap_or(false);
    if !parallel {
        temp = tempfile::NamedTempFile::new_in(&directory).map_err(|_| "无法创建更新文件。")?;
        total = 0;
        hash = Sha256::new();
        downloaded.store(0, std::sync::atomic::Ordering::Relaxed);
        let mut response = http
            .get(&url)
            .send()
            .and_then(|res| res.error_for_status())
            .map_err(|_| "安装包下载失败，请检查网络。")?;
        let mut buffer = vec![0; 128 * 1024];
        loop {
            let count = response
                .read(&mut buffer)
                .map_err(|_| "下载中断，请重新下载。")?;
            if count == 0 {
                break;
            }
            total += count as u64;
            if total > update.size {
                return Err("安装包大小异常。".into());
            }
            downloaded.store(total, std::sync::atomic::Ordering::Relaxed);
            hash.update(&buffer[..count]);
            temp.write_all(&buffer[..count])
                .map_err(|_| "无法写入安装包，请检查剩余空间。")?;
        }
    }
    if total != update.size || format!("{:x}", hash.finalize()) != update.digest {
        return Err("安装包校验失败，请重新下载。".into());
    }
    // GitHub attests the outer artifact ZIP. Only unpack it after verification.
    #[cfg(any(target_os = "macos", target_os = "windows", test))]
    if update.artifact.is_some() {
        let mut installer =
            tempfile::NamedTempFile::new_in(&directory).map_err(|_| "无法创建安装包。")?;
        actions::extract_installer(temp.as_file_mut(), &update.name, installer.as_file_mut())?;
        temp = installer;
    }
    let path = directory.join(&update.name);
    temp.persist(&path).map_err(|_| "保存安装包失败。")?;
    Ok(path)
}

#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    state: tauri::State<'_, Updater>,
    build: String,
) -> Result<String, String> {
    let pending = state.0.lock().await;
    let update = pending
        .as_ref()
        .filter(|u| u.build == build)
        .cloned()
        .ok_or("请重新检查更新。")?;
    #[cfg(target_os = "android")]
    {
        let url = download_url(&update);
        let mirror = option_env!("AUTOBACKUP_UPDATE_MIRROR")
            .filter(|base| update.artifact.is_none() && base.starts_with("https://"))
            .map(|base| {
                format!(
                    "{}/{}/{}",
                    base.trim_end_matches('/'),
                    update.tag,
                    update.name
                )
            })
            .unwrap_or_default();
        let _: serde_json::Value = tauri_plugin_autobackup_permissions::handle(&app)
            .run_mobile_plugin_async(
                "enqueueUpdate",
                serde_json::json!({
                    "url": url, "mirror": mirror, "size": update.size, "digest": update.digest,
                    "tag": update.tag, "build": update.build
                }),
            )
            .await
            .map_err(|_| "无法启动后台下载，请检查系统下载管理器。".to_owned())?;
        Ok("queued".to_owned())
    }
    #[cfg(not(target_os = "android"))]
    {
        let downloaded = state.1.clone();
        downloaded.store(0, std::sync::atomic::Ordering::Relaxed);
        let directory = app
            .path()
            .app_cache_dir()
            .map_err(|_| "无法定位更新目录。")?
            .join("updates");
        let path =
            tauri::async_runtime::spawn_blocking(move || fetch(&update, directory, &downloaded))
                .await
                .map_err(|_| "下载更新中断。")??;
        #[cfg(target_os = "macos")]
        {
            tauri::async_runtime::spawn_blocking(move || install_macos(path))
                .await
                .map_err(|_| "安装更新中断。")??;
            app.exit(0);
            Ok("已安装新版，正在重启 AutoBackup。".into())
        }
        #[cfg(not(target_os = "macos"))]
        {
            use tauri_plugin_opener::OpenerExt;
            #[cfg(target_os = "linux")]
            if path.extension().is_some_and(|ext| ext == "AppImage") {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))
                    .map_err(|_| "无法设置运行权限。")?;
                app.opener()
                    .reveal_item_in_dir(&path)
                    .map_err(|_| "无法打开更新目录。")?;
                return Ok("已定位新版 AppImage，请替换旧文件。".into());
            }
            app.opener()
                .open_path(path.to_string_lossy().into_owned(), None::<&str>)
                .map_err(|_| "打开安装包失败。")?;
            Ok("已打开安装包，请按系统提示完成升级。".into())
        }
    }
}

#[cfg(target_os = "macos")]
fn install_macos(path: PathBuf) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|_| "无法定位当前应用。")?;
    let result = std::process::Command::new("/bin/bash")
        .args([
            "--noprofile",
            "--norc",
            "-c",
            include_str!("macos-update.sh"),
        ])
        .arg("autobackup-update")
        .arg(path)
        .arg(exe)
        .arg(std::process::id().to_string())
        .env_remove("BASH_ENV")
        .output()
        .map_err(|_| "无法启动自动安装程序。")?;
    if !result.status.success() {
        let error = String::from_utf8_lossy(&result.stderr);
        return Err(error.lines().last().unwrap_or("自动安装失败。").to_owned());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn feed_accepts_only_repository_tags() {
        let feed =
            format!(r#"<entry><link href="{REPOSITORY}/releases/tag/v0.1.0-preview.35"/></entry>"#);
        assert_eq!(feed_tag(&feed), Some("v0.1.0-preview.35"));
        assert_eq!(feed_tag(&feed.replace("qiphon", "other")), None);
        assert_eq!(feed_tag(&feed.replace("v0.1", "v../x")), None);
        assert_eq!(feed_tag("<html>login</html>"), None);
    }

    #[test]
    fn preview_feed_uses_numeric_order_within_a_release_series() {
        fn entry(tag: &str) -> String {
            format!(r#"<entry><link href="{REPOSITORY}/releases/tag/{tag}"/></entry>"#)
        }
        let old = entry("v1.0.0-preview.99");
        let new = entry("v1.0.0-preview.104");
        let other = entry("v0.9.0-preview.999");
        for feed in [format!("{old}{other}{new}"), format!("{new}{old}")] {
            assert_eq!(feed_tag(&feed), Some("v1.0.0-preview.104"));
        }
        let stable = entry("v1.0.0");
        assert_eq!(feed_tag(&format!("{stable}{new}")), Some("v1.0.0"));
    }

    fn release(build: u64) -> Release {
        Release {
            tag_name: format!("v0.1.0-preview.{build}"),
            draft: false,
            body: Some(format!("Build: {REPOSITORY}/actions/runs/{build}")),
            assets: vec![Asset {
                name: "app.apk".into(),
                state: "uploaded".into(),
                size: 45,
                digest: Some(format!("sha256:{}", "b".repeat(64))),
            }],
        }
    }

    #[test]
    fn desktop_download_uses_the_selected_source() {
        let mut update = latest(vec![release(42)], "app.apk", 0).unwrap();
        update.name = "autobackup-macos-universal.app.zip".into();
        assert_eq!(
            download_url(&update),
            format!(
                "{REPOSITORY}/releases/download/{}/{}",
                update.tag, update.name
            )
        );
        update.tag = "Actions #42".into();
        update.artifact = Some(123);
        assert_eq!(download_url(&update), actions::artifact_url(123));
        update.name = "autobackup-windows-x64.exe".into();
        assert_eq!(download_url(&update), actions::artifact_url(123));
    }

    #[test]
    fn selects_newest_complete_matching_build() {
        let mut draft = release(40);
        draft.draft = true;
        let mut incomplete = release(41);
        incomplete.assets[0].digest = None;
        let found = latest(
            vec![draft, incomplete, release(28), release(27)],
            "app.apk",
            26,
        )
        .unwrap();
        assert_eq!(found.build, "28");
        assert!(latest(vec![release(28)], "app.apk", 28).is_none());
        assert!(latest(vec![release(29)], "other.apk", 28).is_none());
    }
}
