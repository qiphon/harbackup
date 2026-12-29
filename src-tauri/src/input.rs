//! A grant is local, temporary and exclusive. The UI renews it while the
//! selected peer remains visible. Never log input, credentials or peer URLs.
use crate::lan_sharing::shared;
use autobackup_lan::input::{Delivery, InputEvent};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use tokio::sync::{Mutex, mpsc, oneshot, watch};

const LEASE: Duration = Duration::from_secs(5);
const HOLD: Duration = Duration::from_millis(1800);

#[derive(Clone, Copy, Default, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    #[default]
    All,
    Keyboard,
    Mouse,
}

impl Scope {
    fn allows(self, event: &InputEvent) -> bool {
        use InputEvent::*;
        match event {
            Move { .. } | Point { .. } | Button { .. } | Scroll { .. } => {
                !matches!(self, Self::Keyboard)
            }
            Key { .. } | Text { .. } => !matches!(self, Self::Mouse),
            Action { .. } => matches!(self, Self::All),
            Reset => true,
        }
    }
}

#[derive(Default)]
pub struct Input(Mutex<Option<Consent>>);

struct Consent {
    link: String,
    expires: watch::Sender<Option<Instant>>,
}

impl Consent {
    fn new(link: String, now: Instant) -> (Self, watch::Receiver<Option<Instant>>) {
        let (expires, rx) = watch::channel(Some(now + LEASE));
        (Self { link, expires }, rx)
    }

    fn renew(&mut self, link: &str, now: Instant) -> bool {
        self.link == link && self.extend(now)
    }

    fn extend(&self, now: Instant) -> bool {
        !self.expires.is_closed()
            && self.expires.send_if_modified(|deadline| {
                if deadline.is_some_and(|until| until > now) {
                    *deadline = Some(now + LEASE);
                    true
                } else {
                    false
                }
            })
    }
}

#[derive(Default)]
struct HoldGuard(Option<Instant>);
impl HoldGuard {
    fn received(&mut self, now: Instant) {
        self.0 = Some(now + HOLD);
    }
    fn release_due(&mut self, now: Instant) -> bool {
        self.0.take_if(|until| *until <= now).is_some()
    }
}

#[cfg(target_os = "android")]
async fn android(app: &AppHandle, command: &str, events: &[InputEvent]) -> Result<(), String> {
    let sent_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let result: serde_json::Value = tokio::time::timeout(
        Duration::from_secs(2),
        crate::lan_sharing::native(
            app,
            command,
            serde_json::json!({"events": events, "sentAt": sent_at}),
        ),
    )
    .await
    .map_err(|_| "键鼠服务响应超时。")?
    .map_err(|_| "无法访问系统键鼠服务。")?;
    if result["ok"] != true {
        return Err(
            "请解锁手机，在无障碍设置中启用 AutoBackup 键鼠服务，并在应用内重新授权。".into(),
        );
    }
    Ok(())
}

struct Device {
    #[cfg(desktop)]
    desktop: crate::input_desktop::Desktop,
    #[cfg(target_os = "android")]
    app: AppHandle,
}
impl Device {
    async fn start(_app: AppHandle) -> Result<Self, String> {
        #[cfg(desktop)]
        return Ok(Self {
            desktop: crate::input_desktop::Desktop::new()?,
        });
        #[cfg(target_os = "android")]
        {
            android(&_app, "inputStart", &[]).await?;
            Ok(Self { app: _app })
        }
        #[cfg(target_os = "ios")]
        Err("iOS 只能作为控制端。".into())
    }
    async fn apply(&mut self, events: &[InputEvent], valid: impl Fn() -> bool) -> bool {
        if !valid() {
            return false;
        }
        #[cfg(desktop)]
        return events
            .iter()
            .all(|event| valid() && self.desktop.apply(event).is_ok());
        #[cfg(target_os = "android")]
        return android(&self.app, "inputEvents", events).await.is_ok();
        #[cfg(target_os = "ios")]
        {
            let _ = events;
            false
        }
    }
}

// Keep the native driver on a single thread, even on platforms where OS
// handles cannot be moved between async runtime workers.
async fn run(
    app: AppHandle,
    scope: Scope,
    mut inbox: mpsc::Receiver<Delivery>,
    mut expires: watch::Receiver<Option<Instant>>,
    started: oneshot::Sender<Result<(), String>>,
) {
    let mut device = match Device::start(app).await {
        Ok(device) => device,
        Err(error) => {
            let _ = started.send(Err(error));
            return;
        }
    };
    let mut held = HoldGuard::default();
    let mut tick = tokio::time::interval(Duration::from_millis(100));
    #[cfg(target_os = "android")]
    let mut native_tick = Instant::now();
    let mut active = started.send(Ok(())).is_ok();
    while active {
        let now = Instant::now();
        if expires.borrow().is_none_or(|until| until <= now) || inbox.is_closed() {
            break;
        }
        if held.release_due(now) && !device.apply(&[InputEvent::Reset], || true).await {
            break;
        }
        #[cfg(target_os = "android")]
        if native_tick.elapsed() >= Duration::from_secs(1) {
            if !device.apply(&[], || true).await {
                break;
            }
            native_tick = now;
        }
        tokio::select! {
            biased;
            change = expires.changed() => { if change.is_err() { break; } },
            _ = tick.tick() => {},
            result = inbox.recv() => {
                let Some(mut delivery) = result else { break };
                delivery.events.retain(|event| scope.allows(event));
                held.received(Instant::now());
                active = device.apply(&delivery.events, || {
                    !inbox.is_closed() && !delivery.cancelled()
                        && expires.borrow().is_some_and(|until| until > Instant::now())
                }).await;
                // Android may suspend the WebView in another app. Renew only
                // on authenticated traffic accepted by the visible native
                // control, never from this worker's own idle timer.
                #[cfg(target_os = "android")]
                if active {
                    native_tick = Instant::now();
                    let state = device.app.state::<Input>();
                    if let Ok(slot) = state.0.try_lock() {
                        if let Some(consent) = slot.as_ref() {
                            consent.extend(native_tick);
                        }
                    }
                }
                delivery.finish(active);
            }
        }
    }
    drop(inbox);
    #[cfg(target_os = "android")]
    let _ = android(&device.app, "inputStop", &[]).await;
    drop(device);
}

#[tauri::command]
pub async fn input_allow(
    window: tauri::WebviewWindow,
    app: AppHandle,
    link: String,
    scope: Option<Scope>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("请在主窗口授权键鼠控制。".into());
    }
    let sharing = shared(&app).await?;
    let state = app.state::<Input>();
    let mut slot = state.0.lock().await;
    if slot.as_ref().is_some_and(|s| !s.expires.is_closed()) {
        return Err("请先停止当前键鼠授权。".into());
    }
    let inbox = sharing.allow_remote_input(&link).await?;
    let (consent, expires) = Consent::new(link, Instant::now());
    let (started, ready) = oneshot::channel();
    let handle = app.clone();
    std::thread::Builder::new()
        .name("lan-input".into())
        .spawn(move || {
            tauri::async_runtime::block_on(run(
                handle,
                scope.unwrap_or_default(),
                inbox,
                expires,
                started,
            ))
        })
        .map_err(|_| "无法启动键鼠服务。")?;
    *slot = Some(consent);
    drop(slot);
    ready.await.map_err(|_| "键鼠服务已关闭。")?
}

#[tauri::command]
pub async fn input_status(app: AppHandle, link: String) -> bool {
    app.state::<Input>()
        .0
        .lock()
        .await
        .as_mut()
        .is_some_and(|s| s.renew(&link, Instant::now()))
}

pub(crate) async fn stop(app: &AppHandle, link: Option<&str>) {
    let state = app.state::<Input>();
    let mut slot = state.0.lock().await;
    if let Some(session) = slot.take_if(|s| link.is_none_or(|target| target == s.link)) {
        session.expires.send_replace(None);
        session.expires.closed().await;
    }
}

#[tauri::command]
pub async fn input_revoke(app: AppHandle, link: String) {
    stop(&app, Some(&link)).await;
}

#[tauri::command]
pub async fn input_settings(_app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    return android(&_app, "inputSettings", &[]).await;
    #[cfg(not(target_os = "android"))]
    Err("仅 Android 需要无障碍设置。".into())
}

#[tauri::command]
pub async fn input_send(
    app: AppHandle,
    link: String,
    events: Vec<InputEvent>,
) -> Result<(), String> {
    shared(&app).await?.send_input(&link, &events).await
}

#[cfg(test)]
mod tests;
