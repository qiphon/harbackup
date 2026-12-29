use crate::browser_download::{allowed_url, download};
use crate::log_event::browser_cleanup;
use serde::Serialize;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, State};
use url::Url;
use uuid::Uuid;

#[cfg(not(mobile))]
mod dot;

#[derive(Clone)]
struct DownloadRequest {
    url: Url,
    name: Option<String>,
    cookie: Option<String>,
    user_agent: Option<String>,
}

#[derive(Clone, Serialize)]
pub struct Download {
    id: String,
    name: String,
    status: &'static str,
    detail: String,
    received: u64,
    total: Option<u64>,
    #[serde(skip)]
    seed: Option<Arc<tempfile::NamedTempFile>>,
    #[serde(skip)]
    request: Option<Arc<DownloadRequest>>,
    #[serde(skip)]
    cancel: tokio::sync::watch::Sender<bool>,
}

#[derive(Default)]
pub struct BrowserDownloads {
    #[cfg(not(mobile))]
    dot_script: Arc<Mutex<String>>,
    records: Arc<Mutex<Vec<Download>>>,
    #[cfg(mobile)]
    channel: std::sync::OnceLock<tauri::ipc::Channel<serde_json::Value>>,
}

fn forget_retry_cookies(items: &mut [Download]) {
    for task in items {
        if let Some(request) = task.request.as_mut() {
            // Don't interrupt a download already holding its own request.
            Arc::make_mut(request).cookie = None;
        }
    }
}

fn browser_closed(app: &AppHandle, log_dir: Option<&std::path::Path>) {
    use tauri::Emitter;
    let result = app.state::<BrowserDownloads>().records.lock()
        .map(|mut tasks| forget_retry_cookies(&mut tasks)).is_ok();
    browser_cleanup(log_dir, "retryCookies", if result { "ok" } else { "error" });
    let _ = app.emit_to("main", "browser-closed", ());
}

#[tauri::command]
pub fn browser_downloads(downloads: State<'_, BrowserDownloads>) -> Vec<Download> {
    downloads
        .records
        .lock()
        .map(|items| items.clone())
        .unwrap_or_default()
}

#[tauri::command]
pub fn cancel_browser_download(downloads: State<'_, BrowserDownloads>, id: String) -> Result<(), String> {
    let mut items = downloads.records.lock().map_err(|_| "无法读取下载记录。")?;
    if let Some(task) = items.iter_mut().find(|item| item.id == id && item.status == "downloading") {
        task.cancel.send_replace(true);
        task.status = "cancelled";
    }
    Ok(())
}

pub(crate) fn seed(app: &AppHandle, id: &str) -> Result<Vec<u8>, String> {
    let downloads = app.state::<BrowserDownloads>();
    let file = downloads.records.lock().map_err(|_| "无法读取记录。")?.iter()
        .find(|d| d.id == id && d.status == "saved").and_then(|d| d.seed.clone())
        .ok_or("种子不可用或超过 4 MiB，请手动导入。")?;
    std::fs::read(file.path()).map_err(|_| "读取种子失败。".into())
}

#[cfg(mobile)]
fn show_progress(app: AppHandle, id: String) {
    tauri::async_runtime::spawn(async move {
        loop {
            let items = browser_downloads(app.state::<BrowserDownloads>());
            let Some(task) = items.iter().find(|item| item.id == id) else {
                break;
            };
            let active = matches!(task.status, "downloading" | "saving");
            let mut lines = Vec::new();
            let mut badge = String::new();
            for item in items.iter().filter(|item| matches!(item.status, "downloading" | "saving")) {
                let size = format!("{:.1} MB", item.received as f64 / 1048576.0);
                let label = match item.total {
                    _ if item.status == "saving" => "保存中".into(),
                    Some(n) if item.received >= n => "保存中".into(),
                    Some(n) => format!("{}%", item.received.saturating_mul(100) / n),
                    None => "下载中".into(),
                };
                if badge.is_empty() {
                    badge = label.clone();
                }
                lines.push(format!("{} · {} · {}", item.name, label, size));
            }
            let notice = if active {
                String::new()
            } else if task.status == "cancelled" {
                format!("已中断 · {}", task.name)
            } else if task.status == "saved" {
                format!("已保存 · {}", task.name)
            } else {
                format!("下载失败 · {}", task.detail)
            };
            let _: Result<serde_json::Value, _> = tauri_plugin_autobackup_permissions::handle(&app)
                .run_mobile_plugin_async(
                    "browserProgress",
                    serde_json::json!({
                        "badge":badge, "summary":lines.join("\n"), "notice":notice
                    }),
                )
                .await;
            if !active {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        }
    });
}

fn queue_download(
    app: AppHandle,
    url: Url,
    name: Option<String>,
    cookie: Option<String>,
    user_agent: Option<String>,
) {
    let records = Arc::clone(&app.state::<BrowserDownloads>().records);
    let name = crate::browser_download::archive_name(&url).or(name);
    let request = Arc::new(DownloadRequest { url: url.clone(), name: name.clone(), cookie, user_agent });
    let (cancel, signal) = tokio::sync::watch::channel(false);
    let id = Uuid::new_v4().to_string();
    {
        let Ok(mut items) = records.lock() else {
            return;
        };
        items.insert(
            0,
            Download {
                id: id.clone(),
                name: name
                    .as_deref()
                    .filter(|name| !name.is_empty())
                    .map(str::to_owned)
                    .or_else(|| {
                        url.path_segments()?
                            .next_back()
                            .filter(|name| !name.is_empty())
                            .map(str::to_owned)
                    })
                    .unwrap_or_else(|| "网页文件".into()),
                status: "downloading",
                detail: String::new(),
                received: 0,
                total: None,
                cancel,
                seed: None,
                request: Some(request.clone()),
            },
        );
        let at_capacity = items
            .iter()
            .filter(|item| matches!(item.status, "downloading" | "saving"))
            .count()
            > 2;
        if at_capacity {
            items[0].status = "failed";
            items[0].detail = "同时最多下载两个文件，请等当前下载完成后重试。".into();
        }
        if items.len() > 30
            && let Some(index) = items.iter().rposition(|item| !matches!(item.status, "downloading" | "saving"))
        {
            items.remove(index);
        }
        #[cfg(mobile)]
        show_progress(app.clone(), id.clone());
        if at_capacity {
            drop(items);
            crate::log_event::DownloadTrace::new(crate::system_log::directory(&app).ok())
                .log("error", "queue", Some("busy"));
            return;
        }
    }
    start_transfer(app, id, request, signal);
}

#[tauri::command]
pub fn retry_browser_download(app: AppHandle, id: String) -> Result<(), String> {
    let downloads = app.state::<BrowserDownloads>();
    let mut items = downloads.records.lock().map_err(|_| "无法读取下载记录。")?;
    let (id, request, signal) = prepare_retry(&mut items, &id)?;
    drop(items);
    #[cfg(mobile)]
    show_progress(app.clone(), id.clone());
    start_transfer(app, id, request, signal);
    Ok(())
}

fn prepare_retry(items: &mut [Download], id: &str)
    -> Result<(String, Arc<DownloadRequest>, tokio::sync::watch::Receiver<bool>), String>
{
    if items.iter().filter(|item| matches!(item.status, "downloading" | "saving")).count() >= 2 {
        return Err("同时最多下载两个文件，请稍后重试。".into());
    }
    let task = items.iter_mut().find(|item| item.id == id)
        .ok_or("下载记录已失效，请重新打开网页下载。")?;
    if !matches!(task.status, "failed" | "cancelled") {
        return Err("该任务无法重试。".into());
    }
    let request = task.request.clone().ok_or("请重新打开网页下载。")?;
    // A fresh ID prevents late progress or completion from the old attempt.
    task.id = Uuid::new_v4().to_string();
    let (cancel, signal) = tokio::sync::watch::channel(false);
    task.cancel = cancel;
    task.status = "downloading";
    task.detail.clear();
    task.received = 0;
    task.total = None;
    Ok((task.id.clone(), request, signal))
}

fn start_transfer(
    app: AppHandle,
    id: String,
    request: Arc<DownloadRequest>,
    signal: tokio::sync::watch::Receiver<bool>,
) {
    let records = Arc::clone(&app.state::<BrowserDownloads>().records);
    tauri::async_runtime::spawn(async move {
        let trace = crate::log_event::DownloadTrace::new(crate::system_log::directory(&app).ok());
        trace.log("start", "transfer", None);
        let tracking = records.clone();
        let key = id.clone();
        let report = move |bytes: u64, total: Option<u64>| {
            if let Ok(mut items) = tracking.lock()
                && let Some(item) = items.iter_mut().find(|item| item.id == key && item.status == "downloading")
            {
                item.total = total;
                item.received = if bytes == 0 { 0 } else { item.received + bytes };
            }
        };
        let saving = records.clone();
        let save_id = id.clone();
        let save_trace = trace.clone();
        let begin_save = move || {
            let mut items = saving.lock().map_err(|_| "无法读取下载记录。")?;
            let task = items.iter_mut().find(|item| item.id == save_id && item.status == "downloading")
                .ok_or("下载已中断。")?;
            task.status = "saving";
            drop(items);
            save_trace.log("start", "save", None);
            Ok::<(), &'static str>(())
        };
        let result = save_download(&app, request, report, signal, begin_save).await;
        // Drop the records lock before touching the log file.
        let mut items = match records.lock() {
            Ok(items) => items,
            Err(_) => return trace.log("error", "save", Some("busy")),
        };
        let Some(item) = items.iter_mut().find(|item| item.id == id && item.status != "cancelled") else {
            drop(items);
            return trace.log("cancel", "transfer", None);
        };
        match result {
            Ok((name, location, seed)) => {
                item.seed = seed;
                item.name = name;
                item.status = "saved";
                item.request = None;
                item.detail = location;
                drop(items);
                trace.log("ok", "save", None);
            }
            Err(error) => {
                let saving = item.status == "saving";
                item.status = "failed";
                item.detail = error.clone();
                drop(items);
                trace.failed(saving, &error);
            }
        }
    });
}

async fn save_download(
    app: &AppHandle,
    request: Arc<DownloadRequest>,
    report: impl Fn(u64, Option<u64>) + Sync + Send + 'static,
    signal: tokio::sync::watch::Receiver<bool>,
    begin_save: impl FnOnce() -> Result<(), &'static str> + Send + 'static,
) -> Result<(String, String, Option<Arc<tempfile::NamedTempFile>>), String> {
    #[cfg(mobile)]
    let directory = app.path().app_cache_dir();
    #[cfg(not(mobile))]
    let directory = app.path().download_dir();
    let directory = directory.map_err(|_| "无法定位下载目录。")?;
    let staged = tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
        std::fs::create_dir_all(&directory).map_err(|_| "无法创建下载目录。")?;
        let DownloadRequest { url, name, cookie, user_agent } = (*request).clone();
        let (file, name) = download(url, name, cookie, user_agent, &directory, &report, signal)?;
        begin_save()?;
        let seed = (name.to_ascii_lowercase().ends_with(".torrent")
            && file.as_file().metadata().is_ok_and(|m| m.len() <= 4 * 1024 * 1024))
            .then(|| {
                let temp = tempfile::NamedTempFile::new_in(&directory).ok()?;
                std::fs::copy(file.path(), temp.path()).ok()?;
                Some(Arc::new(temp))
            }).flatten();
        #[cfg(mobile)]
        return Ok((file, name, seed));
        #[cfg(not(mobile))]
        {
            let mut file = file;
            for index in 0..1000 {
                let candidate = if index == 0 {
                    name.clone()
                } else {
                    format!("{index}-{name}")
                };
                let path = directory.join(&candidate);
                match file.persist_noclobber(&path) {
                    Ok(_) => return Ok((candidate, path.display().to_string(), seed)),
                    Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
                        file = error.file
                    }
                    Err(_) => return Err("无法保存到下载目录。".into()),
                }
            }
            Err("下载目录中有太多同名文件。".into())
        }
    })
    .await
    .map_err(|_| "下载任务意外中止。")??;
    #[cfg(mobile)]
    {
        #[derive(serde::Deserialize)]
        struct Saved {
            location: String,
            name: Option<String>,
        }
        let (file, name, seed) = staged;
        let saved: Saved = tauri_plugin_autobackup_permissions::handle(app)
            .run_mobile_plugin_async(
                "saveBrowserDownload",
                serde_json::json!({ "path": file.path(), "name": name }),
            )
            .await
            .map_err(|_| "无法保存到系统下载目录。")?;
        Ok((saved.name.unwrap_or(name), saved.location, seed))
    }
    #[cfg(not(mobile))]
    Ok(staged)
}

pub(crate) fn valid_dot(color: &str, size: u8) -> bool {
    (44..=88).contains(&size) && color.len() == 7 && color.starts_with('#')
        && color.bytes().skip(1).all(|b| b.is_ascii_hexdigit())
}

fn show_tools(app: &AppHandle, url: &Url) {
    use tauri::Emitter;
    if !allowed_url(url) && url.scheme() != "magnet" { return; }
    let _ = app.emit_to("main", "browser-tools", url.as_str());
    #[cfg(not(mobile))]
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.unminimize();
        let _ = main.set_focus();
    }
}

#[tauri::command]
pub async fn open_browser(
    app: AppHandle,
    address: String,
    user_agent: Option<String>,
    desktop_mode: Option<bool>,
    dot_color: Option<String>,
    dot_size: Option<u8>,
    resume: Option<bool>,
) -> Result<(), String> {
    let color = dot_color.as_deref().unwrap_or("#105442");
    let size = dot_size.unwrap_or(58);
    let resume = resume.unwrap_or(false);
    if !valid_dot(color, size) { return Err("小圆点设置无效。".into()); }
    if let Some(agent) = &user_agent
        && (agent.trim().is_empty() || agent.len() > 512
            || !agent.bytes().all(|b| (32..=126).contains(&b)))
    {
        return Err("无效的浏览器 UA。".into());
    }
    let address = address.trim();
    let value = if address.contains("://") {
        address.to_owned()
    } else {
        format!("https://{address}")
    };
    let url = Url::parse(&value)
        .ok()
        .filter(allowed_url)
        .ok_or("请输入有效的 HTTP 或 HTTPS 网址。")?;
    #[cfg(mobile)]
    {
        #[derive(serde::Deserialize)]
        struct Request {
            tools: Option<String>,
            step: Option<String>,
            state: Option<String>,
            url: Option<String>,
            name: Option<String>,
            cookie: Option<String>,
            user_agent: Option<String>,
        }
        let downloads = app.state::<BrowserDownloads>();
        let channel = downloads.channel.get_or_init(|| {
            let handle = app.clone();
            let log_dir = crate::system_log::directory(&app).ok();
            tauri::ipc::Channel::new(move |message| {
                let Ok(request) = message.deserialize::<Request>() else { return Ok(()) };
                match request.tools.as_deref() {
                    Some("closed") => browser_closed(&handle, log_dir.as_deref()),
                    Some("cleanup") => {
                        if let (Some(step), Some(state)) = (request.step, request.state) {
                            browser_cleanup(log_dir.as_deref(), &step, &state);
                        }
                    }
                    action @ (None | Some("open")) => {
                        if let Some(url) = request.url.as_deref().and_then(|s| Url::parse(s).ok()) {
                            if action.is_some() {
                                show_tools(&handle, &url);
                            } else {
                                queue_download(handle.clone(), url, request.name, request.cookie, request.user_agent);
                            }
                        }
                    }
                    _ => {}
                }
                Ok(())
            })
        });
        let _: serde_json::Value = tauri_plugin_autobackup_permissions::handle(&app)
            .run_mobile_plugin_async(
                "openBrowser",
                serde_json::json!({
                    "dotColor": color, "dotSize": size, "resume": resume,
                    "url": url.as_str(), "downloads": channel, "userAgent": user_agent,
                    "githubArtifacts": include_str!("github-artifacts.js"),
                    "videoDefaults": include_str!("browser-video.js"),
                    "remoteNavigation": include_str!("browser-remote.js"),
                    "desktopViewport": desktop_mode.unwrap_or(false).then_some(include_str!("desktop-viewport.js")),
                }),
            )
            .await
            .map_err(|_| "无法打开应用内浏览器。")?;
    }
    #[cfg(not(mobile))]
    {
        let _ = desktop_mode;
        use tauri::{
            WebviewUrl, WebviewWindowBuilder,
            webview::{DownloadEvent, NewWindowResponse},
        };
        // User-Agent is fixed at WebView creation. Reuse only matching windows.
        use sha2::{Digest, Sha256};
        let label = match &user_agent {
            Some(agent) => format!("browser-{:x}", Sha256::digest(agent.as_bytes())),
            None => "browser".to_owned(),
        };
        let appearance = format!("window.dispatchEvent(new CustomEvent('autobackup-dot',{{detail:{{color:'{color}',size:{size}}}}}))");
        let dot_script = app.state::<BrowserDownloads>().dot_script.clone();
        *dot_script.lock().map_err(|_| "无法更新小圆点。")? = appearance.clone();
        if let Some(browser) = app.get_webview_window(&label) {
            if !resume || browser.url().ok().as_ref() != Some(&url) {
                browser.navigate(url).map_err(|_| "无法打开网页。")?;
            }
            let _ = browser.eval(&appearance);
            browser.set_focus().map_err(|_| "无法切换到浏览器。")?;
            return Ok(());
        }
        let owner = app.clone();
        let archive_agent = user_agent.clone();
        let mut builder = WebviewWindowBuilder::new(&app, label.clone(), WebviewUrl::External(url));
        if let Some(agent) = &user_agent {
            builder = builder.user_agent(agent);
        }
        let position_file = app.path().app_config_dir().map_err(|_| "无法读取浏览器配置。")?
            .join("browser-dot.json");
        let saved_position = position_file.clone();
        let token = Uuid::new_v4().to_string();
        let tools_url = format!("https://tools.autobackup.invalid/{token}");
        #[cfg(target_os = "windows")]
        {
            // Keep even older WebView2 runtimes separate from the main app.
            let root = app.path().app_cache_dir().map_err(|_| "无法创建浏览器缓存。")?;
            builder = builder.data_directory(root.join(&label));
        }
        let browser = builder
            .title("AutoBackup 浏览器")
            .inner_size(1024.0, 720.0)
            .incognito(true)
            .initialization_script_for_all_frames(include_str!("browser-video.js"))
            .initialization_script(include_str!("browser_exit.js")
                .replace("__DOT_POSITION__", &dot::position(&position_file))
                .replace("__DOT_SESSION__", &token)
                .replace("__DOT_COLOR__", color).replace("__DOT_SIZE__", &size.to_string()))
            .on_page_load(move |window, payload| {
                if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                    let _ = window.eval("window.dispatchEvent(new Event('autobackup-loading'))");
                    return;
                }
                let position = dot::position(&saved_position);
                let _ = window.eval(format!("window.dispatchEvent(new CustomEvent('autobackup-loaded',{{detail:{position}}}))"));
                if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
                    && payload.url().host_str() == Some("github.com") {
                    let _ = window.eval(include_str!("github-artifacts.js"));
                }
                if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
                    && let Ok(script) = dot_script.lock() {
                    let _ = window.eval(script.as_str());
                }
            })
            .on_navigation(move |url| {
                if crate::browser_download::archive_name(url).is_some() {
                    let app = owner.clone();
                    let id = label.clone();
                    let target = url.clone();
                    let agent = archive_agent.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        let Some(browser) = app.get_webview_window(&id) else { return };
                        if !browser.url().is_ok_and(|page| page.scheme() == "https" && page.host_str() == Some("github.com")) {
                            return;
                        }
                        let cookie = if target.host_str() == Some("github.com") {
                            browser.cookies_for_url(target.clone()).ok().map(|cookies| {
                                cookies.iter().map(|c| format!("{}={}", c.name(), c.value()))
                                    .collect::<Vec<_>>().join("; ")
                            }).filter(|value| !value.is_empty())
                        } else { None };
                        queue_download(app, target, None, cookie, agent);
                    });
                    return false;
                }
                if url.scheme() == "magnet" {
                    let app = owner.clone();
                    let link = url.clone();
                    tauri::async_runtime::spawn(async move { show_tools(&app, &link); });
                    return false;
                }
                if url.as_str() == tools_url {
                    let handle = owner.clone();
                    let id = label.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Some(browser) = handle.get_webview_window(&id)
                            && let Ok(current) = browser.url() {
                            show_tools(&handle, &current);
                        }
                    });
                    return false;
                }
                if url.as_str() == "https://exit.autobackup.invalid/" {
                    if let Some(browser) = owner.get_webview_window(&label) {
                        tauri::async_runtime::spawn(async move {
                            let _ = browser.close();
                        });
                    }
                    return false;
                }
                allowed_url(url)
            })
            .on_new_window({
                let main = app.clone();
                move |url, _| {
                    if url.host_str() == Some("position.autobackup.invalid") {
                        if dot::save(&position_file, &token, &url).is_err() {
                            eprintln!("无法保存浏览器悬浮按钮位置。");
                        }
                        return NewWindowResponse::Deny;
                    }
                    if url.scheme() == "magnet" {
                        let handle = main.clone();
                        tauri::async_runtime::spawn(async move { show_tools(&handle, &url); });
                    }
                    NewWindowResponse::Deny
                }
            })
            .on_download(move |webview, event| {
                let user_agent = user_agent.clone();
                if let DownloadEvent::Requested { url, destination } = event {
                    let app = webview.app_handle().clone();
                    let name = destination
                        .file_name()
                        .and_then(|name| name.to_str())
                        .map(str::to_owned);
                    // The download handler runs on the WebView thread. Query cookies afterwards.
                    tauri::async_runtime::spawn_blocking(move || {
                        let cookie = webview
                            .cookies_for_url(url.clone())
                            .ok()
                            .map(|cookies| {
                                cookies
                                    .iter()
                                    .map(|cookie| format!("{}={}", cookie.name(), cookie.value()))
                                    .collect::<Vec<_>>()
                                    .join("; ")
                            })
                            .filter(|cookie| !cookie.is_empty());
                        queue_download(app, url, name, cookie, user_agent);
                    });
                    return false;
                }
                true
            })
            .build()
            .map_err(|_| "无法创建浏览器窗口。")?;
        let owner = app.clone();
        let browser_label = browser.label().to_owned();
        let log_dir = crate::system_log::directory(&app).ok();
        use std::sync::atomic::{AtomicBool, Ordering};
        let requested = AtomicBool::new(false);
        browser.on_window_event(move |event| match event {
            tauri::WindowEvent::CloseRequested { .. } => {
                // Tauri dispatches a request without forwarding the platform's
                // completion callback. Do not report this as a verified wipe.
                let submitted = owner.get_webview_window(&browser_label)
                    .is_some_and(|view| view.clear_all_browsing_data().is_ok());
                requested.store(true, Ordering::Relaxed);
                browser_cleanup(log_dir.as_deref(), "desktop", if submitted { "requested" } else { "error" });
            }
            tauri::WindowEvent::Destroyed => {
                if !requested.load(Ordering::Relaxed) {
                    browser_cleanup(log_dir.as_deref(), "desktop", "unconfirmed");
                }
                browser_closed(&owner, log_dir.as_deref());
            }
            _ => {}
        });
    }
    Ok(())
}

#[tauri::command]
pub async fn open_download_folder(app: AppHandle) -> Result<(), String> {
    #[cfg(mobile)]
    {
        tauri_plugin_autobackup_permissions::handle(&app)
            .run_mobile_plugin_async::<serde_json::Value>("openDownloadFolder", ())
            .await
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(mobile))]
    {
        use tauri_plugin_opener::OpenerExt;
        let dir = app
            .path()
            .download_dir()
            .map_err(|_| "无法定位下载目录。")?;
        std::fs::create_dir_all(&dir).map_err(|_| "无法访问下载目录。")?;
        app.opener()
            .open_path(dir.to_string_lossy().into_owned(), None::<&str>)
            .map_err(|_| "无法打开下载目录。")?;
    }
    Ok(())
}

#[derive(Clone, Serialize, serde::Deserialize)]
pub struct Bookmark {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub category: String,
    pub url: String,
    pub title: String,
}

pub fn validate_bookmarks(items: &[Bookmark]) -> Result<(), String> {
    if items.iter().any(|b| b.title.chars().count() > 120 || b.category.chars().count() > 32 ||
        !Url::parse(&b.url).ok().is_some_and(|url| allowed_url(&url))) {
        return Err("书签包含无效网址或标题。".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_bookmarks(
    app: AppHandle, action: String, address: String, title: String, imported: Vec<Bookmark>, category: Option<String>,
) -> Result<Option<Vec<Bookmark>>, String> {
    #[cfg(mobile)]
    {
        if !matches!(action.as_str(), "list" | "add" | "rename" | "remove" | "merge")
            || (matches!(action.as_str(), "add" | "rename")
                && !Url::parse(&address).ok().is_some_and(|url| allowed_url(&url))) {
            return Err("无效的书签网址。".into());
        }
        let category = category.unwrap_or_default();
        if category.chars().count() > 32 { return Err("分类名称过长。".into()); }
        validate_bookmarks(&imported)?;
        #[derive(serde::Deserialize)]
        struct Bookmarks { items: Vec<Bookmark> }
        let data: Bookmarks = tauri_plugin_autobackup_permissions::handle(&app)
            .run_mobile_plugin_async("browserBookmarks", serde_json::json!({
                "action":action,"category":category,"address":address,"title":title,
                "imported":serde_json::json!(imported).to_string()
            }))
            .await.map_err(|_| "无法读写书签。".to_owned())?;
        Ok(Some(data.items))
    }
    #[cfg(not(mobile))]
    {
        let _ = (app, action, address, title, imported, category);
        Ok(None)
    }
}

fn document_title(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let start = lower.find("<title")? + 6;
    if !lower[start..].starts_with('>') && !lower[start..].starts_with(char::is_whitespace) {
        return None;
    }
    let body = &html[start + html[start..].find('>')? + 1..];
    let text = &body[..body.to_ascii_lowercase().find("</title>")?];
    Some(text.split_whitespace().collect::<Vec<_>>().join(" ")
        .replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"")
        .replace("&#39;", "'").replace("&amp;", "&").chars().take(120).collect())
}

// Only for explicitly entered addresses. Never send browser cookies or fetch imported URLs.
#[tauri::command]
pub async fn bookmark_title(address: String) -> Option<String> {
    use std::io::Read;
    let url = Url::parse(&address).ok().filter(allowed_url)?;
    tauri::async_runtime::spawn_blocking(move || {
        let client = reqwest::blocking::Client::builder()
            .timeout(std::time::Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::none()).build().ok()?;
        let response = client.get(url).send().ok()?;
        if !response.status().is_success() { return None; }
        let mut head = Vec::new();
        response.take(128 * 1024).read_to_end(&mut head).ok()?;
        document_title(&String::from_utf8_lossy(&head))
    }).await.ok().flatten()
}

#[test]
fn extracts_title_and_ignores_incomplete_documents() {
    assert_eq!(document_title("<TITLE lang='zh'> 文档 &amp; 资料 </TITLE>").as_deref(), Some("文档 & 资料"));
    assert_eq!(document_title("<title>missing"), None);
}

#[cfg(test)]
mod retry_tests {
    use super::*;

    fn failed() -> Download {
        Download {
            id: "old".into(),
            name: "a.zip".into(),
            status: "failed",
            detail: "network error".into(),
            received: 42,
            total: Some(100),
            seed: None,
            request: Some(Arc::new(DownloadRequest {
                url: Url::parse("https://example.org/a.zip?token=private").unwrap(),
                name: Some("a.zip".into()),
                cookie: Some("session=private".into()),
                user_agent: Some("browser".into()),
            })),
            cancel: tokio::sync::watch::channel(true).0,
        }
    }

    #[test]
    fn closing_the_browser_forgets_retry_cookies_without_cancelling_downloads() {
        let mut tasks = [failed()];
        let active = tasks[0].request.clone().unwrap();
        forget_retry_cookies(&mut tasks);
        let (_, retry, _) = prepare_retry(&mut tasks, "old").unwrap();
        assert!(retry.cookie.is_none());
        assert!(active.cookie.is_some());
        assert_eq!(active.url, retry.url);
    }

    #[test]
    fn retry_is_private_and_isolated_from_previous_attempt() {
        let mut tasks = [failed()];
        assert!(!serde_json::to_string(&tasks).unwrap().contains("private"));
        let (id, request, signal) = prepare_retry(&mut tasks, "old").unwrap();
        assert_ne!(id, "old");
        assert_eq!(request.cookie.as_deref(), Some("session=private"));
        assert!(!*signal.borrow());
        assert_eq!(tasks[0].received, 0);
        assert_eq!(tasks[0].total, None);
        assert!(tasks[0].detail.is_empty());
        assert!(prepare_retry(&mut tasks, "old").is_err());
        assert!(prepare_retry(&mut tasks, &id).is_err());
    }

    #[test]
    fn retry_respects_capacity_and_preserves_failed_record() {
        let mut tasks = [failed(), failed(), failed()];
        tasks[1].status = "downloading";
        tasks[2].status = "saving";
        assert!(prepare_retry(&mut tasks, "old").is_err());
        assert_eq!(tasks[0].status, "failed");
        tasks[2].status = "saved";
        assert!(prepare_retry(&mut tasks, "old").is_ok());
    }
}
