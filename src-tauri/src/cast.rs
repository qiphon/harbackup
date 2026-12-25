use crate::lan_sharing::shared;
use autobackup_lan::sharing::Sharing;
use ring::rand::SecureRandom;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, CHACHA20_POLY1305};
use std::{sync::Arc, time::Duration};
use tauri::{AppHandle, Manager};
use tokio::sync::Mutex;

const MAX: usize = 1_500_000;
struct Sender {
    sharing: Arc<Sharing>,
    link: String,
    key: LessSafeKey,
    id: uuid::Uuid,
}

#[derive(Default)]
pub struct Cast(Mutex<Option<Sender>>);

pub(crate) fn cipher(bytes: &[u8; 32]) -> LessSafeKey {
    LessSafeKey::new(UnboundKey::new(&CHACHA20_POLY1305, bytes).expect("32-byte key"))
}

pub(crate) fn seal(key: &LessSafeKey, frame: String) -> Result<Vec<u8>, String> {
    if frame.is_empty() || frame.len() > MAX { return Err("投屏画面大小异常。".into()); }
    let mut data = frame.into_bytes();
    let mut nonce = [0u8; 12];
    ring::rand::SystemRandom::new().fill(&mut nonce).map_err(|_| "无法创建投屏会话。")?;
    key.seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::empty(), &mut data)
        .map_err(|_| "投屏加密失败。")?;
    data.extend_from_slice(&nonce);
    Ok(data)
}

pub(crate) fn open(key: &LessSafeKey, data: &mut [u8]) -> Result<String, String> {
    if !(29..=MAX+28).contains(&data.len()) { return Err("投屏数据无效。".into()); }
    let (body, nonce) = data.split_at_mut(data.len() - 12);
    let nonce = Nonce::try_assume_unique_for_key(nonce).map_err(|_| "投屏数据无效。")?;
    let plain = key.open_in_place(nonce, Aad::empty(), body).map_err(|_| "画面验证失败，请重新配对。")?;
    String::from_utf8(plain.to_vec()).map_err(|_| "投屏数据无效。".into())
}

pub(crate) async fn stop(app: &AppHandle) {
    let state = app.state::<Cast>();
    let mut slot = state.0.lock().await;
    if let Some(sender) = slot.take() {
        sender.sharing.clear_screen().await;
        #[cfg(mobile)]
        let _ = crate::lan_sharing::native::<serde_json::Value>(app, "screenStop", ()).await;
    }
}

#[tauri::command]
pub async fn screen_stop(app: AppHandle) { stop(&app).await; }

#[tauri::command]
pub async fn screen_active(app: AppHandle) -> bool {
    let state = app.state::<Cast>();
    let slot = state.0.lock().await;
    slot.is_some()
}

#[tauri::command]
pub async fn screen_start(app: AppHandle, link: String, edge: Option<u16>) -> Result<(), String> {
    let edge = edge.unwrap_or(1440);
    if !matches!(edge, 960 | 1440 | 1920 | 2560) { return Err("无效的投屏画质。".into()); }
    let sharing = shared(&app).await?;
    let key = cipher(&sharing.screen_key(&link).await?);
    let id = uuid::Uuid::new_v4();
    let state = app.state::<Cast>();
    {
        let mut slot = state.0.lock().await;
        if slot.is_some() { return Err("请先停止当前投屏。".into()); }
        *slot = Some(Sender { sharing, link, key, id });
    }
    #[cfg(mobile)]
    {
        if let Err(error) = crate::lan_sharing::native::<serde_json::Value>(&app, "screenStart", serde_json::json!({ "edge": edge })).await {
            stop(&app).await;
            return Err(format!("未能开始投屏，请确认系统录屏授权。{error}"));
        }
        tauri::async_runtime::spawn(pump(app.clone(), id));
    }
    Ok(())
}

#[cfg(mobile)]
async fn pump(app: AppHandle, id: uuid::Uuid) {
    let mut last_frame = std::time::Instant::now();
    let mut next = tokio::time::Instant::now();
    loop {
        tokio::time::sleep_until(next).await;
        next = tokio::time::Instant::now() + Duration::from_millis(67);
        let frame = crate::lan_sharing::native::<serde_json::Value>(&app, "screenFrame", ()).await;
        let state = app.state::<Cast>();
        let slot = state.0.lock().await;
        let Some(sender) = slot.as_ref().filter(|s| s.id == id) else { return };
        let Ok(frame) = frame else { break };
        if frame["ended"] == true { break; }
        if let Some(value) = frame["jpeg"].as_str().filter(|v| !v.is_empty()) {
            last_frame = std::time::Instant::now();
            let Ok(bytes) = seal(&sender.key, value.into()) else { break };
            sender.sharing.publish_screen(sender.link.clone(), bytes).await;
        } else if last_frame.elapsed() >= Duration::from_secs(10) {
            break;
        }
    }
    stop(&app).await;
}

#[tauri::command]
pub async fn screen_frame(app: AppHandle, frame: String) -> Result<(), String> {
    let state = app.state::<Cast>();
    let slot = state.0.lock().await;
    let sender = slot.as_ref().ok_or("投屏已停止。")?;
    let bytes = seal(&sender.key, frame)?;
    sender.sharing.publish_screen(sender.link.clone(), bytes).await;
    Ok(())
}

#[tauri::command]
pub async fn screen_read(app: AppHandle, link: String) -> Result<String, String> {
    let sharing = shared(&app).await?;
    let key = cipher(&sharing.screen_key(&link).await?);
    let response = sharing.client()?.get(format!("{link}/screen"))
        .timeout(Duration::from_secs(3)).send().await.map_err(|_| "设备无法连接。")?;
    if !response.status().is_success() { return Err("等待对方向本机投屏…".into()); }
    let mut response = response;
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "画面中断。")? {
        if data.len() + chunk.len() > MAX + 28 { return Err("投屏画面过大。".into()); }
        data.extend_from_slice(&chunk);
    }
    open(&key, &mut data)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_selected_peer_can_open_intact_frames() {
        let key = cipher(&[1; 32]);
        let mut packet = seal(&key, "jpeg".into()).unwrap();
        assert_eq!(open(&key, &mut packet.clone()).unwrap(), "jpeg");
        assert!(open(&cipher(&[2; 32]), &mut packet.clone()).is_err());
        packet[0] ^= 1;
        assert!(open(&key, &mut packet).is_err());
    }
}

#[tauri::command]
pub fn screen_platform() -> &'static str { std::env::consts::OS }

// Each peer owns one opaque window label. Never expose connection URLs in labels.
#[cfg(desktop)]
#[derive(Default)]
pub struct Viewer(Mutex<std::collections::HashMap<String, String>>);

#[cfg(desktop)]
#[tauri::command]
pub async fn open_cast_window(
    window: tauri::WebviewWindow,
    viewer: tauri::State<'_, Viewer>,
    link: String,
    close: bool,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("请从主窗口打开投屏。".into());
    }
    let mut windows = viewer.0.lock().await;
    let app = window.app_handle();
    let existing = windows.get(&link).and_then(|label| app.get_webview_window(label));
    if close {
        if let Some(existing) = existing {
            existing.close().map_err(|e| e.to_string())?;
        }
        windows.remove(&link);
    } else if let Some(existing) = existing {
        existing.unminimize().map_err(|e| e.to_string())?;
        existing.set_focus().map_err(|e| e.to_string())?;
    } else {
        let (name, mut session) = shared(app).await?.watch_connection(&link).await
            .ok_or("设备已断开。")?;
        let label = format!("cast-viewer-{}", uuid::Uuid::new_v4());
        let child = tauri::WebviewWindowBuilder::new(app, label.clone(), tauri::WebviewUrl::App("index.html".into()))
            .title(name)
            .inner_size(960.0, 640.0)
            .min_inner_size(360.0, 300.0)
            .build()
            .map_err(|e| e.to_string())?;
        let (closed, mut destroyed) = tokio::sync::watch::channel(());
        child.on_window_event(move |event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                let _ = closed.send(());
            }
        });
        windows.insert(link, label.clone());
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::select! {
                _ = session.changed() => {
                    if let Some(view) = handle.get_webview_window(&label) {
                        let _ = view.destroy();
                    }
                }
                _ = destroyed.changed() => {}
            }
            let state = handle.state::<Viewer>();
            state.0.lock().await.retain(|_, current| *current != label);
        });
    }
    Ok(())
}

#[cfg(desktop)]
#[tauri::command]
pub async fn cast_window_peers(
    window: tauri::WebviewWindow,
    viewer: tauri::State<'_, Viewer>,
) -> Result<(Vec<autobackup_lan::sharing::Connection>, Vec<String>), String> {
    let link = {
        let mut windows = viewer.0.lock().await;
        if window.label() == "main" {
            windows.retain(|_, label| window.app_handle().get_webview_window(label).is_some());
            return Ok((Vec::new(), windows.keys().cloned().collect()));
        }
        windows.iter().find_map(|(link, label)| {
            (label.as_str() == window.label()).then(|| link.clone())
        }).ok_or("未找到对应的投屏窗口。")?
    };
    let mut peers = match shared(window.app_handle()).await {
        Ok(sharing) => sharing.connections().await,
        Err(_) => Vec::new(),
    };
    peers.retain(|peer| peer.link == link);
    if peers.is_empty() { let _ = window.destroy(); }
    Ok((peers, vec![link]))
}
