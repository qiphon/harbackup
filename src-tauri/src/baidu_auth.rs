use crate::auth_storage::{self, SavedAuth};
use baidu_netdisk::{
    BaiduClient, DEVICE_VERIFICATION_URL, DeviceCode, Error, OAuthApp, Tokens, loopback,
};
use serde::Serialize;
use std::{
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State};
#[cfg(not(mobile))]
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Mutex;

const LOCK_ERROR: &str = "无法读取百度授权状态，请重新打开应用。";

#[derive(Default)]
pub struct AuthSession(Mutex<AuthState>);

#[derive(Default)]
enum AuthState {
    #[default]
    Idle,
    Device {
        app: Arc<OAuthApp>,
        code: Arc<DeviceCode>,
        deadline: Instant,
        next_poll: Instant,
        interval: Duration,
        polling: bool,
    },
    Failed(String),
    Connected {
        app: Arc<OAuthApp>,
        tokens: Arc<Tokens>,
        expires_at: u64,
    },
}

fn now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn mode(app: &OAuthApp) -> &'static str {
    if app.uses_directory_auth() {
        "loopback"
    } else {
        "device_code"
    }
}

async fn connect(
    handle: &AppHandle,
    app: Arc<OAuthApp>,
    tokens: Tokens,
) -> Result<AuthState, String> {
    let expires_at = now_seconds().saturating_add(tokens.expires_in);
    auth_storage::save(
        handle,
        Some(&SavedAuth {
            app: (*app).clone(),
            tokens: Some(tokens.clone()),
            expires_at,
        }),
    )
    .await?;
    Ok(AuthState::Connected {
        app,
        tokens: Arc::new(tokens),
        expires_at,
    })
}

async fn start_app(
    handle: &AppHandle,
    state: &AuthState,
    app_key: &str,
    secret_key: &str,
) -> Result<Arc<OAuthApp>, String> {
    if !matches!(state, AuthState::Idle | AuthState::Failed(_)) {
        return Err("请先取消当前授权或断开连接。".into());
    }
    let app_key = app_key.trim();
    let secret_key = secret_key.trim();
    let app = if !app_key.is_empty() && !secret_key.is_empty() {
        OAuthApp::new(app_key, secret_key, &loopback::redirect_uri())
    } else if secret_key.is_empty() {
        let saved = auth_storage::load(handle)
            .await?
            .filter(|record| record.app.client_id() == app_key)
            .ok_or("请输入百度开放平台的 App Key 和 Secret Key。")?;
        saved.app.with_directory_auth(false)
    } else {
        return Err("请输入百度开放平台的 App Key 和 Secret Key。".into());
    };
    #[cfg(target_os = "macos")]
    crate::mac_folder::forget(handle)?;
    auth_storage::save(
        handle,
        Some(&SavedAuth {
            app: app.clone(),
            tokens: None,
            expires_at: 0,
        }),
    )
    .await?;
    Ok(Arc::new(app))
}

async fn renew(handle: &AppHandle, state: &mut AuthState) -> Result<(), String> {
    let AuthState::Connected {
        app,
        tokens,
        expires_at,
    } = state
    else {
        return Ok(());
    };
    let now = now_seconds();
    if *expires_at > now.saturating_add(60) {
        return Ok(());
    }
    let can_refresh = !app.uses_directory_auth() && !tokens.refresh_token.is_empty();
    if !can_refresh && *expires_at > now {
        return Ok(());
    }
    if can_refresh {
        let request_app = Arc::clone(app);
        let request_tokens = Arc::clone(tokens);
        let result = tauri::async_runtime::spawn_blocking(move || {
            BaiduClient::new()?.refresh(&request_app, &request_tokens.refresh_token)
        })
        .await
        .unwrap_or(Err(Error::Transport));
        match result {
            Ok(refreshed) => {
                *state = connect(handle, Arc::clone(app), refreshed).await?;
                return Ok(());
            }
            Err(Error::OAuth(
                "invalid_grant" | "expired_token" | "invalid_client" | "invalid_refresh_token",
            )) => {}
            Err(_) if *expires_at > now_seconds() => return Ok(()),
            Err(_) => return Err("续期失败，请检查网络后重试。已保留本机授权。".into()),
        }
    }
    auth_storage::save(
        handle,
        Some(&SavedAuth {
            app: (**app).clone(),
            tokens: None,
            expires_at: 0,
        }),
    )
    .await?;
    *state = AuthState::Failed("百度网盘授权已失效，请重新授权。".into());
    Ok(())
}

impl AuthSession {
    pub(crate) async fn config_backup_credentials(
        &self,
        handle: &AppHandle,
    ) -> Result<(Arc<Tokens>, &'static str), String> {
        let mut state = self.0.lock().await;
        renew(handle, &mut state).await?;
        match &*state {
            AuthState::Connected { tokens, app, .. } => Ok((Arc::clone(tokens), mode(app))),
            AuthState::Failed(reason) => Err(reason.clone()),
            _ => Err("请先连接百度网盘。".into()),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthStatus {
    Idle,
    Pending,
    Connected,
}

#[derive(Serialize)]
pub struct AuthSnapshot {
    status: AuthStatus,
    error: Option<String>,
    user_code: Option<String>,
    saved_app_key: Option<String>,
    #[cfg(target_os = "android")]
    recovery: Option<String>,
}

#[tauri::command]
pub async fn baidu_auth_status(
    handle: AppHandle,
    session: State<'_, AuthSession>,
) -> Result<AuthSnapshot, String> {
    let mut state = session.0.lock().await;
    let mut storage_error = None;
    if matches!(*state, AuthState::Idle) {
        match auth_storage::load(&handle).await {
            Ok(Some(SavedAuth {
                app,
                tokens: Some(tokens),
                expires_at,
            })) => {
                *state = AuthState::Connected {
                    app: Arc::new(app),
                    tokens: Arc::new(tokens),
                    expires_at,
                };
            }
            Ok(_) => {}
            Err(error) => storage_error = Some(error),
        }
    }
    let renewal_error = renew(&handle, &mut state).await.err();
    let mut user_code = None;
    let (status, error) = match &*state {
        AuthState::Idle => (AuthStatus::Idle, None),
        AuthState::Failed(reason) => (AuthStatus::Idle, Some(reason.clone())),
        AuthState::Device { deadline, .. }
            if Instant::now() >= *deadline =>
        {
            *state = AuthState::Idle;
            (
                AuthStatus::Idle,
                Some("本次授权已超时，请重新发起。".into()),
            )
        }
        AuthState::Device { code, .. } => {
            user_code = Some(code.user_code.clone());
            (AuthStatus::Pending, None)
        }
        AuthState::Connected { .. } => (AuthStatus::Connected, None),
    };
    let saved_app = if matches!(status, AuthStatus::Idle) {
        auth_storage::load(&handle)
            .await
            .ok()
            .flatten()
            .map(|record| record.app)
    } else {
        None
    };
    #[cfg(target_os = "android")]
    let recovery = tauri_plugin_autobackup_permissions::handle(&handle)
        .run_mobile_plugin_async::<serde_json::Value>("baiduRecoveryStatus", ())
        .await
        .ok()
        .and_then(|result| result["status"].as_str().map(str::to_owned));
    #[cfg(target_os = "android")]
    let recovery = if recovery.as_deref() == Some("saved") && option_env!("AUTOBACKUP_SIGNER").is_none() {
        Some("temporary".to_owned())
    } else {
        recovery
    };
    Ok(AuthSnapshot {
        #[cfg(target_os = "android")]
        recovery,
        status,
        error: error.or(renewal_error).or(storage_error),
        user_code,
        saved_app_key: saved_app.as_ref().map(|app| app.client_id().to_owned()),
    })
}

async fn open_authorization_page(handle: &AppHandle, url: &str) -> Result<(), String> {
    #[cfg(mobile)]
    {
        tauri_plugin_autobackup_permissions::handle(handle)
            .run_mobile_plugin_async::<serde_json::Value>(
                "openAuthorizationPage",
                serde_json::json!({ "url": url }),
            )
            .await
            .map(|_| ())
            .map_err(|_| "无法打开百度授权页面。".into())
    }
    #[cfg(not(mobile))]
    {
        handle
            .opener()
            .open_url(url, Some("inAppBrowser"))
            .map_err(|_| "无法打开百度授权页面。".into())
    }
}

#[tauri::command]
pub async fn baidu_start_device_auth(
    handle: AppHandle,
    app_key: String,
    secret_key: String,
) -> Result<(), String> {
    let session = handle.state::<AuthSession>();
    let mut state = session.0.lock().await;
    let app = start_app(&handle, &state, &app_key, &secret_key).await?;
    let request_app = Arc::clone(&app);
    let code = tauri::async_runtime::spawn_blocking(move || {
        BaiduClient::new()?.start_device_auth(&request_app)
    })
    .await
    .map_err(|_| LOCK_ERROR)?
    .map_err(auth_error)?;
    let now = Instant::now();
    let interval = Duration::from_secs(code.interval.max(5));
    *state = AuthState::Device {
        app,
        deadline: now + Duration::from_secs(code.expires_in.min(1800)),
        next_poll: now + interval,
        interval,
        polling: false,
        code: Arc::new(code),
    };
    Ok(())
}

#[tauri::command]
pub async fn baidu_open_device_page(handle: AppHandle) -> Result<(), String> {
    let session = handle.state::<AuthSession>();
    if !matches!(*session.0.lock().await, AuthState::Device { .. }) {
        return Err("请先获取设备授权码。".into());
    }
    open_authorization_page(&handle, DEVICE_VERIFICATION_URL).await
}

#[tauri::command]
pub async fn baidu_poll_device_auth(handle: AppHandle) -> Result<(), String> {
    let (app, code) = {
        let session = handle.state::<AuthSession>();
        let mut state = session.0.lock().await;
        let AuthState::Device {
            app,
            code,
            deadline,
            next_poll,
            polling,
            ..
        } = &mut *state
        else {
            return Ok(());
        };
        let now = Instant::now();
        if *polling || now < *next_poll || now >= *deadline {
            return Ok(());
        }
        *polling = true;
        (Arc::clone(app), Arc::clone(code))
    };
    let request_app = Arc::clone(&app);
    let request_code = Arc::clone(&code);
    let result = tauri::async_runtime::spawn_blocking(move || {
        BaiduClient::new()?.poll_device_auth(&request_app, &request_code)
    })
    .await
    .unwrap_or(Err(Error::Transport));
    let session = handle.state::<AuthSession>();
    let mut state = session.0.lock().await;
    let AuthState::Device {
        code: active,
        next_poll,
        interval,
        polling,
        ..
    } = &mut *state
    else {
        return Ok(());
    };
    if !Arc::ptr_eq(&code, active) {
        return Ok(());
    }
    *polling = false;
    match result {
        Ok(tokens) => {
            *state = match connect(&handle, app, tokens).await {
                Ok(connected) => connected,
                Err(reason) => AuthState::Failed(reason),
            };
        }
        Err(Error::OAuth("authorization_pending")) => *next_poll = Instant::now() + *interval,
        Err(Error::OAuth("slow_down") | Error::Http(429)) => {
            *interval = interval.saturating_add(Duration::from_secs(5));
            *next_poll = Instant::now() + *interval;
        }
        Err(error) => *state = AuthState::Failed(auth_error(error)),
    }
    Ok(())
}

#[tauri::command]
pub async fn baidu_reset_auth(
    handle: AppHandle,
    session: State<'_, AuthSession>,
    forget: bool,
) -> Result<(), String> {
    let mut state = session.0.lock().await;
    if forget || matches!(*state, AuthState::Connected { .. }) {
        #[cfg(target_os = "macos")]
        crate::mac_folder::forget(&handle)?;
        auth_storage::save(&handle, None).await?;
    }
    *state = AuthState::Idle;
    Ok(())
}

fn auth_error(error: Error) -> String {
    match error {
        Error::InvalidCallback => "回调地址或授权状态不匹配。请复制本次授权后的完整网址。",
        Error::OAuth("invalid_client") => "百度拒绝了应用凭据。请核对 App Key 和 Secret Key。",
        Error::OAuth("expired_token") => "设备授权码已失效，请重新获取。",
        Error::OAuth("invalid_grant") => "授权码无效或已使用。请取消后重新发起授权。",
        Error::OAuth("access_denied") => "百度授权已被拒绝。请取消后重新发起授权。",
        Error::Http(429) => "百度请求过于频繁。请稍后再试。",
        Error::Timeout | Error::Transport => "无法连接百度授权接口。请检查网络后重试。",
        _ => "百度授权未完成。请检查开放平台的应用权限和回调地址。",
    }
    .into()
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn profile_history(handle: AppHandle) -> Result<Vec<String>, String> {
    #[derive(serde::Deserialize)]
    struct History { items: Vec<String> }
    let history: History = tauri_plugin_autobackup_permissions::handle(&handle)
        .run_mobile_plugin_async("profileHistory", ()).await
        .map_err(|_| "无法读取本机备份记录。".to_owned())?;
    Ok(history.items)
}

#[cfg(target_os = "android")]
#[derive(serde::Deserialize)]
struct ProfileSettings {
    bookmarks: Option<Vec<crate::browser::Bookmark>>,
    scopes: Vec<String>,
    mode: String,
    lan: Option<String>,
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn local_profile(
    handle: AppHandle,
    session: State<'_, AuthSession>,
    action: String,
    password: String,
    folder: String,
    include_login: bool,
    scopes: Option<Vec<String>>,
    history_id: Option<String>,
) -> Result<serde_json::Value, String> {
    use serde_json::{Value, json};
    use crate::lan_sharing;
    let importing = matches!(action.as_str(), "import" | "history");
    if (!importing && action != "export") || password.encode_utf16().count() < 10 {
        return Err("请检查备份操作和配置密码。".into());
    }
    let settings = if importing { None } else {
        crate::config_backup::app_directory(&folder)?;
        Some(json!({
            "bookmarks": crate::browser::browser_bookmarks(handle.clone(), "list".into(), String::new(), String::new(), vec![], None).await?,
            "scopes": scopes.unwrap_or_else(|| vec!["files".to_owned()]),
            "lan": lan_sharing::saved_name(&handle)?,
        }).to_string())
    };
    let result: Value = tauri_plugin_autobackup_permissions::handle(&handle)
        .run_mobile_plugin_async("localProfile", json!({
            "action":action, "password":password, "folder":folder, "includeLogin":include_login,
            "historyId":history_id, "settings":settings,
        })).await.map_err(|e| e.to_string())?;
    if result["done"] != true { return Ok(json!({"done":false})); }
    let folder = result["folder"].as_str().ok_or("配置中缺少目录。")?;
    crate::config_backup::app_directory(folder)?;
    if !importing {
        return Ok(json!({"done":true, "folder":folder, "remembered":result["remembered"]}));
    }
    let record: SavedAuth = serde_json::from_str(result["record"].as_str().ok_or("配置缺少凭据。")?)
        .map_err(|_| "无法读取配置中的凭据。".to_string())?;
    let settings = result["settings"].as_str().map(serde_json::from_str::<ProfileSettings>)
        .transpose().map_err(|_| "配置选项损坏。")?;
    if let Some(s) = &settings {
        crate::browser::validate_bookmarks(s.bookmarks.as_deref().unwrap_or_default())?;
        if !matches!(s.mode.as_str(), "images" | "videos" | "both" | "off")
            || s.scopes.len() > 4
            || s.scopes.iter().any(|v| !matches!(v.as_str(), "images" | "videos" | "files" | "folder"))
            || s.lan.as_deref().is_some_and(|v| !autobackup_lan::sharing::valid_name(v))
        { return Err("配置选项无效。".into()); }
    }
    let mut state = session.0.lock().await;
    if matches!(*state, AuthState::Device { .. }) {
        return Err("请先取消正在进行的设备码授权。".into());
    }
    let previous = lan_sharing::saved_name(&handle)?;
    let plugin = tauri_plugin_autobackup_permissions::handle(&handle);
    let _: Value = plugin.run_mobile_plugin_async("mediaBackup", json!({"folder":folder,"mode":"off"}))
        .await.map_err(|_| "无法暂停旧的后台备份。".to_owned())?;
    if let Some(s) = &settings {
        lan_sharing::restore_name(&handle, s.lan.as_deref())?;
    }
    if let Err(error) = auth_storage::save(&handle, Some(&record)).await {
        if settings.is_some() { let _ = lan_sharing::restore_name(&handle, previous.as_deref()); }
        return Err(error);
    }
    *state = AuthState::Idle;
    drop(state);
    if let Some(items) = settings.as_ref().and_then(|s| s.bookmarks.as_ref()) {
        crate::browser::browser_bookmarks(handle.clone(), "merge".into(), String::new(), String::new(), items.clone(), None).await
            .map_err(|_| "凭据已恢复，但浏览器书签合并失败。".to_string())?;
    }
    Ok(json!({
        "done":true, "folder":folder, "hasLogin":record.tokens.is_some(),
        "scopes":settings.as_ref().map(|s| &s.scopes),
        "mode":settings.as_ref().map(|s| &s.mode)
    }))
}
