mod gesture;
mod input;
#[cfg(target_os = "macos")]
mod mac;
mod motion;
#[cfg(target_os = "macos")]
mod quartz;
#[cfg(any(target_os = "macos", test))]
mod stream;
#[cfg(any(windows, test))]
mod touchpad;
#[cfg(windows)]
mod windows;
use crate::{
    cast::{cipher, open, seal},
    lan_sharing::shared,
};
use enigo::{Axis, Button, Coordinate, Direction, Enigo, Mouse, Settings};
use motion::{Capture, window_offset};
use serde::{Deserialize, Serialize};
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{Manager, PhysicalPosition, State, WebviewWindow};
use tokio::sync::watch;

#[derive(Default)]
pub struct Receiver(Mutex<Option<watch::Sender<Instant>>>);

const LEASE: Duration = Duration::from_secs(2);
const DRAG_TIMEOUT: Duration = Duration::from_millis(600);

// Wake on input or revocation. A background thread sleeping in a polling loop
// can miss many frames when the system coalesces timers.
async fn next_input<T>(
    lease: &mut watch::Receiver<Instant>,
    inbox: &mut tokio::sync::mpsc::Receiver<T>,
    drag: Option<Instant>,
) -> Option<T> {
    loop {
        let expires = *lease.borrow_and_update() + LEASE;
        let deadline = drag.map_or(expires, |last| expires.min(last + DRAG_TIMEOUT));
        if Instant::now() >= deadline {
            return None;
        }
        tokio::select! {
            biased;
            renewed = lease.changed() => renewed.ok()?,
            _ = tokio::time::sleep_until(deadline.into()) => return None,
            packet = inbox.recv() => return packet,
        }
    }
}

#[derive(Serialize, Deserialize)]
pub struct Packet {
    x: u16,
    y: u16,
    buttons: u8,
    wheel: i8,
    #[serde(default)]
    horizontal: i8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stroke: Option<input::Stroke>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    gesture: Option<gesture::Gesture>,
    // Keep line deltas for receivers without pixel scrolling.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pixels: Option<[i16; 2]>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    gesture_keys: bool,
}

fn pointer_cipher(secret: &[u8; 32]) -> ring::aead::LessSafeKey {
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret);
    let tag = ring::hmac::sign(&key, b"AutoBackup/mouse/v1");
    cipher(tag.as_ref().try_into().expect("SHA-256 tag is 32 bytes"))
}

fn main_only(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("仅主窗口可操作鼠标".into());
    }
    if cfg!(target_os = "linux") && std::env::var("XDG_SESSION_TYPE").as_deref() == Ok("wayland") {
        return Err("鼠标共享需要 X11 会话。".into());
    }
    Ok(())
}

const BUTTONS: [(u8, Button); 3] = [(1, Button::Left), (2, Button::Right), (4, Button::Middle)];

fn apply(
    mouse: &mut impl Mouse,
    held: &mut u8,
    last_position: &mut Option<(u16, u16)>,
    packet: &Packet,
    typing: bool,
) -> enigo::InputResult<()> {
    // Only the receiver's local consent determines whether pointer data applies.
    if typing {
        return Ok(());
    }
    // A synthetic mouse-moved event between every two gesture frames
    // interrupts some native gesture recognizers.
    let position = (packet.x, packet.y);
    if *last_position != Some(position)
        || *held != packet.buttons
        || (packet.gesture.is_none() && packet.pixels.is_none())
    {
        let (w, h) = mouse.main_display()?;
        let pixel = |v: u16, size: i32| (i64::from(v) * i64::from(size - 1) / 65535) as i32;
        mouse.move_mouse(pixel(packet.x, w), pixel(packet.y, h), Coordinate::Abs)?;
        *last_position = Some(position);
    }
    for (bit, button) in BUTTONS {
        if (*held ^ packet.buttons) & bit != 0 {
            mouse.button(
                button,
                if packet.buttons & bit == 0 {
                    Direction::Release
                } else {
                    Direction::Press
                },
            )?;
            *held ^= bit;
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(pixels) = packet.pixels
        && quartz::scroll(pixels)
    {
        return Ok(());
    }
    if packet.horizontal != 0 {
        mouse.scroll(i32::from(packet.horizontal.clamp(-8, 8)), Axis::Horizontal)?;
    }
    if packet.wheel != 0 {
        mouse.scroll(i32::from(packet.wheel.clamp(-8, 8)), Axis::Vertical)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn mouse_allow(
    window: WebviewWindow,
    state: State<'_, Receiver>,
    link: String,
    keyboard: Option<bool>,
    typing: Option<bool>,
    upgrade: Option<bool>,
) -> Result<(), String> {
    main_only(&window)?;
    let sharing = shared(window.app_handle()).await?;
    let key = pointer_cipher(&sharing.screen_key(&link).await?);
    let typing = typing.unwrap_or(false);
    let keyboard = keyboard.unwrap_or(false);
    if upgrade == Some(true) {
        return if keyboard && !typing && sharing.upgrade_pointer(&link).await {
            Ok(())
        } else {
            Err("鼠标授权已结束，请重新允许对方控制本机鼠标和键盘。".into())
        };
    }
    let mut inbox = if typing {
        if !keyboard {
            return Err("请先允许键盘共享。".into());
        }
        sharing.allow_typing(link).await
    } else {
        sharing.allow_input(link, keyboard).await
    };
    let (tx, mut lease) = watch::channel(Instant::now());
    let runtime = tokio::runtime::Handle::try_current().map_err(|_| "鼠标服务不可用")?;
    *state.0.lock().map_err(|_| "鼠标服务不可用")? = Some(tx);
    // Keep the native input handle on one thread. The UI must renew its lease.
    std::thread::spawn(move || {
        let Ok(mut mouse) = Enigo::new(&Settings::default()) else {
            return;
        };
        let mut last = Instant::now();
        let mut held = 0;
        let mut last_position = None;
        let mut playback = gesture::Playback::default();
        loop {
            let next = next_input(&mut lease, &mut inbox, (held != 0).then_some(last));
            // A sender may exit on Escape without a final packet. Finish the
            // gesture independently of the receiver's longer-lived grant.
            let item = if let Some(deadline) = playback.deadline() {
                match runtime
                    .block_on(async { tokio::time::timeout_at(deadline.into(), next).await })
                {
                    Ok(item) => item,
                    Err(_) => {
                        playback.cancel();
                        continue;
                    }
                }
            } else {
                runtime.block_on(next)
            };
            let Some(frame) = item else { break };
            let Ok(data) = open(&key, &mut frame.body.to_vec()) else {
                break;
            };
            let Ok((nonce, packet)) = serde_json::from_str::<(String, Packet)>(&data) else {
                break;
            };
            if nonce != frame.challenge {
                break;
            }
            if apply(&mut mouse, &mut held, &mut last_position, &packet, typing).is_err() {
                break;
            }
            if !typing && let Some(gesture) = packet.gesture {
                playback.apply(&mut mouse, gesture, frame.keyboard && packet.gesture_keys);
            }
            if let Some(stroke) = &packet.stroke
                && (!frame.keyboard || input::type_key(&mut mouse, stroke).is_err())
            {
                break;
            }
            last = Instant::now();
        }
        playback.cancel();
        for (bit, button) in BUTTONS {
            if held & bit != 0 {
                let _ = mouse.button(button, Direction::Release);
            }
        }
    });
    Ok(())
}

#[tauri::command]
pub async fn mouse_lease(window: WebviewWindow, stop: bool) -> bool {
    if window.label() != "main" {
        return false;
    }
    let renewed = {
        let state = window.state::<Receiver>();
        let Ok(mut slot) = state.0.lock() else {
            return false;
        };
        if stop {
            slot.take();
            return false;
        }
        slot.as_ref().is_some_and(|tx| {
            let expired = tx.borrow().elapsed() >= LEASE;
            !expired && tx.send(Instant::now()).is_ok()
        })
    };
    // Only the owner can renew. Delay the reply, never the revocation or
    // the renewal itself, and never hold the receiver lock while sleeping.
    #[cfg(target_os = "macos")]
    if renewed {
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    renewed
}

#[tauri::command]
pub async fn mouse_send(
    window: WebviewWindow,
    link: String,
    challenge: String,
    packet: Option<Packet>,
    keyboard: Option<bool>,
    typing: Option<bool>,
) -> Result<Option<String>, String> {
    main_only(&window)?;
    let sharing = shared(window.app_handle()).await?;
    let key = pointer_cipher(&sharing.screen_key(&link).await?);
    let typing = typing.unwrap_or(false);
    let endpoint = if typing {
        if !keyboard.unwrap_or(false) {
            return Err("请先开启键盘共享。".into());
        }
        "typing"
    } else if keyboard.unwrap_or(false) {
        "keyboard"
    } else {
        "pointer"
    };
    // The empty authorization probe can include a cold connection. Never
    // extend the deadline for input packets or replay them after a timeout.
    let probe = packet.is_none();
    let timeout = if probe && !typing {
        Duration::from_secs(2)
    } else {
        Duration::from_millis(450)
    };
    let mut request = sharing
        .client()?
        .post(format!("{link}/{endpoint}"))
        .timeout(timeout);
    if let Some(mut packet) = packet {
        packet.gesture_keys = packet.gesture.is_some() && keyboard.unwrap_or(false) && !typing;
        let json = serde_json::to_string(&(challenge, packet)).map_err(|_| "鼠标数据无效")?;
        request = request.body(seal(&key, json)?);
    }
    mouse_reply(request.send().await, endpoint, probe).await
}

// Null tells the controller to negotiate a fresh pointer-only challenge.
// Never retry a packet, a typing-only request, or a transport failure.
async fn mouse_reply(
    reply: reqwest::Result<reqwest::Response>,
    endpoint: &str,
    probe: bool,
) -> Result<Option<String>, String> {
    use reqwest::StatusCode;
    if probe && endpoint == "keyboard" && reply.as_ref().is_ok_and(|response| {
        matches!(response.status(), StatusCode::FORBIDDEN | StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED)
    }) {
        return Ok(None);
    }
    let mut response = reply
        .and_then(reqwest::Response::error_for_status)
        .map_err(|err| {
            if endpoint == "typing" {
                "请确认双方已升级，并在对方设备上选择「仅允许键盘输入」。"
            } else if err.is_timeout() {
                "跨屏连接超时，请检查两台设备的网络。"
            } else if err.status() == Some(reqwest::StatusCode::SERVICE_UNAVAILABLE) {
                "对方设备处理输入超时，请稍后重试。"
            } else if err.status() == Some(reqwest::StatusCode::FORBIDDEN) {
                if endpoint == "keyboard" {
                    "请在对方电脑上重新允许控制鼠标和键盘。"
                } else {
                    "请在对方电脑上选择「允许对方控制本机鼠标」。"
                }
            } else {
                "请确认双方已连接，对方已允许鼠标控制。如需键盘，请双方升级并勾选键盘共享。"
            }
        })?;
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "鼠标连接中断")? {
        if data.len() + chunk.len() > 36 {
            return Err("鼠标响应无效".into());
        }
        data.extend_from_slice(&chunk);
    }
    let nonce = String::from_utf8(data).map_err(|_| "鼠标响应无效")?;
    uuid::Uuid::parse_str(&nonce).map_err(|_| "鼠标响应无效")?;
    Ok(Some(nonce))
}

#[derive(Default, Serialize)]
pub struct Sample {
    x: f64,
    y: f64,
    displays: Vec<[f64; 5]>,
    #[cfg(target_os = "macos")]
    background: bool,
    #[cfg(any(windows, target_os = "macos"))]
    #[serde(skip_serializing_if = "Option::is_none")]
    session: Option<u32>,
    #[cfg(windows)]
    #[serde(skip_serializing_if = "Option::is_none")]
    swipe: Option<gesture::Gesture>,
    #[cfg(target_os = "macos")]
    #[serde(rename = "gestureTap", skip_serializing_if = "Option::is_none")]
    gesture_tap: Option<bool>,
}

// On macOS Tao reports the global cursor at the primary scale, but a
// monitor's bounds and a window's origin at their own backing scales.
fn ratio(primary: f64, local: f64) -> f64 {
    if cfg!(target_os = "macos") {
        primary / local
    } else {
        1.0
    }
}

#[derive(Default)]
pub struct CursorAnchor(tokio::sync::Mutex<Option<Capture>>);

const POSITION_ERROR: &str = "无法读取或移动鼠标，请检查系统权限。";

fn focused(window: &WebviewWindow) -> Result<bool, String> {
    #[cfg(windows)]
    {
        // WebView2 takes keyboard focus from the parent HWND. Check the
        // foreground top-level window, never another window of this process.
        let owner = window.hwnd().map_err(|_| POSITION_ERROR)?;
        let foreground =
            unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow() };
        Ok(!foreground.is_null() && foreground == owner.0)
    }
    #[cfg(not(windows))]
    window.is_focused().map_err(|_| POSITION_ERROR.to_owned())
}

fn cursor(window: &WebviewWindow) -> Result<[f64; 2], String> {
    let p = window.cursor_position().map_err(|_| POSITION_ERROR)?;
    Ok([p.x, p.y])
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn mouse_show_error(window: WebviewWindow) -> Result<(), String> {
    main_only(&window)?;
    let fail = |_| "无法显示跨屏错误。".to_owned();
    if window.is_minimized().map_err(fail)? {
        window.unminimize().map_err(fail)?;
        window.show().map_err(fail)?;
        window.set_focus().map_err(fail)?;
    }
    Ok(())
}

pub(crate) fn desktop_swipe(device: &mut impl enigo::Keyboard, name: &str) -> bool {
    use gesture::Swipe;
    let action = match name {
        "spaceLeft" => Swipe::SpaceLeft,
        "spaceRight" => Swipe::SpaceRight,
        "overview" => Swipe::Overview,
        "appWindows" => Swipe::AppWindows,
        "desktop" => Swipe::Desktop,
        "launcher" => Swipe::Launcher,
        _ => return false,
    };
    action.perform(device, cfg!(target_os = "macos"));
    true
}

#[cfg(target_os = "macos")]
pub(crate) use quartz::stop_edge;

#[cfg(target_os = "macos")]
pub(crate) async fn edge_gestures(window: &WebviewWindow, enter: bool) {
    use tauri::Emitter;
    let Ok(owner) = window.ns_window().map(|ptr| ptr as usize) else {
        return;
    };
    let app = window.app_handle().clone();
    let _ = on_main(window, move |_| {
        if enter {
            quartz::start_edge(owner, move |name| {
                let event = serde_json::json!({ "type": "action", "name": name });
                let _ = app.emit_to("main", "edge-input", event);
            });
        } else {
            stop_edge(owner);
        }
    })
    .await;
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn mouse_gesture_access(
    window: WebviewWindow,
    request: bool,
) -> Result<&'static str, String> {
    main_only(&window)?;
    on_main(&window, move |_| quartz::access(request)).await?
}

#[cfg(target_os = "macos")]
async fn on_main<T: Send + 'static>(
    window: &WebviewWindow,
    task: impl FnOnce(objc2::MainThreadMarker) -> T + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .run_on_main_thread(move || {
            if let Some(mtm) = objc2::MainThreadMarker::new() {
                let _ = tx.send(task(mtm));
            }
        })
        .map_err(|_| POSITION_ERROR)?;
    rx.await.map_err(|_| POSITION_ERROR.to_owned())
}

#[cfg(target_os = "macos")]
fn guard_session(window: WebviewWindow, session: u32) {
    // Never leave an input surface behind if the webview hangs or is unloaded.
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            if on_main(&window, move |_| mac::expire(session))
                .await
                .unwrap_or(true)
            {
                break;
            }
        }
    });
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn mouse_stream(
    window: WebviewWindow,
    session: u32,
    link: String,
    challenge: String,
    route: stream::Route,
) -> Result<bool, String> {
    main_only(&window)?;
    let result = drive_panel(&window, session, link, challenge, route).await;
    let target = result.as_ref().ok().copied().flatten();
    on_main(&window, move |_| mac::finish(session, target)).await??;
    result.map(|point| point.is_some())
}

#[cfg(target_os = "macos")]
async fn drive_panel(
    window: &WebviewWindow,
    id: u32,
    link: String,
    mut challenge: String,
    route: stream::Route,
) -> Result<Option<[f64; 2]>, String> {
    let keyboard = route.keyboard;
    let state = stream::Stream::new(route)?;
    let (_, mut connection) = shared(window.app_handle())
        .await?
        .watch_connection(&link)
        .await
        .ok_or("设备已断开。")?;
    let feed = std::sync::Arc::new(stream::Feed::default());
    let producer = feed.clone();
    on_main(window, move |_| mac::attach(id, state, producer)).await??;
    loop {
        // No main-window dispatch per frame. Only one authenticated request
        // may be in flight, even if AppKit has already sampled the next frame.
        let next = tokio::select! {
            biased;
            _ = connection.changed() => return Err("设备已断开。".into()),
            next = feed.next() => next?,
        };
        let Some((packet, target)) = next else {
            return Ok(None);
        };
        challenge = mouse_send(
            window.clone(),
            link.clone(),
            challenge,
            Some(packet),
            Some(keyboard),
            None,
        )
        .await?
        .ok_or("跨屏授权已失效。")?;
        if target.is_some() {
            return Ok(target);
        }
    }
}

#[tauri::command]
pub async fn mouse_position(
    window: WebviewWindow,
    anchor: State<'_, CursorAnchor>,
    mode: String,
    target: Option<[f64; 2]>,
    session: Option<u32>,
    keyboard: Option<bool>,
    delay: Option<u64>,
) -> Result<Sample, String> {
    main_only(&window)?;
    let fail = |_| POSITION_ERROR.to_owned();
    let mut sample = Sample::default();
    #[cfg(not(target_os = "macos"))]
    let _ = (session, keyboard, delay);
    #[cfg(windows)]
    {
        if mode == "touchpad" && keyboard == Some(true) && focused(&window)? {
            let owner = window.hwnd().map_err(fail)?.0 as usize;
            let (tx, rx) = tokio::sync::oneshot::channel();
            window
                .run_on_main_thread(move || {
                    let _ = tx.send(windows::start(owner));
                })
                .map_err(fail)?;
            if let Ok(Some(id)) = rx.await {
                sample.session = Some(id);
                // Release the raw input subscription even if the view disappears.
                tauri::async_runtime::spawn(async move {
                    loop {
                        tokio::time::sleep(LEASE).await;
                        let (tx, rx) = tokio::sync::oneshot::channel();
                        if window
                            .run_on_main_thread(move || {
                                let _ = tx.send(windows::release(id, true));
                            })
                            .is_err()
                            || rx.await != Ok(false)
                        {
                            break;
                        }
                    }
                });
            }
            return Ok(sample);
        }
        if let Some(id) = session
            && mode == "release"
        {
            window
                .run_on_main_thread(move || {
                    windows::release(id, false);
                })
                .map_err(fail)?;
            return Ok(sample);
        }
    }
    #[cfg(target_os = "macos")]
    {
        // Hidden WKWebViews throttle JS timers. Pace the next sample natively.
        if let Some(ms) = delay {
            tokio::time::sleep(Duration::from_millis(ms.min(35))).await;
        }
        if mode == "capture" {
            let (id, gesture_tap) = on_main(&window, move |mtm| {
                mac::start(mtm, keyboard.unwrap_or(false))
            })
            .await??;
            guard_session(window.clone(), id);
            sample.gesture_tap = Some(gesture_tap);
            sample.session = Some(id);
            return Ok(sample);
        }
        if let Some(id) = session {
            match mode.as_str() {
                "renew" => {
                    // Pace the lease in Rust so a throttled JS timer cannot
                    // stall motion. A late ping cannot renew a newer panel.
                    tokio::time::sleep(Duration::from_millis(400)).await;
                    if let Some(available) = on_main(&window, move |_| mac::renew(id)).await? {
                        sample.session = Some(id);
                        sample.gesture_tap = Some(available);
                    }
                }
                "release" => on_main(&window, move |_| mac::finish(id, None)).await??,
                _ => return Err("鼠标操作无效".into()),
            }
            return Ok(sample);
        }
    }
    if mode == "edge" {
        let scale = window
            .primary_monitor()
            .map_err(fail)?
            .ok_or("没有主屏幕")?
            .scale_factor();
        [sample.x, sample.y] = cursor(&window)?;
        for monitor in window.available_monitors().map_err(fail)? {
            let k = ratio(scale, monitor.scale_factor());
            sample.displays.push([
                monitor.position().x as f64 * k,
                monitor.position().y as f64 * k,
                monitor.size().width as f64 * k,
                monitor.size().height as f64 * k,
                monitor.scale_factor() * k,
            ]);
        }
        return Ok(sample);
    }
    let mut slot = anchor.0.lock().await;
    if mode == "enter" {
        *slot = None;
        // Use the same AppKit surface in the foreground and background. WebKit
        // otherwise consumes pinch/navigation and loses focus on a Dock swipe.
        // The caller creates the panel only after the first authenticated ACK.
        #[cfg(target_os = "macos")]
        {
            sample.background = true;
            return Ok(sample);
        }
        #[cfg(not(target_os = "macos"))]
        {
            window.unminimize().map_err(fail)?;
            window.show().map_err(fail)?;
            window.set_focus().map_err(fail)?;
            window.as_ref().set_focus().map_err(fail)?;
            for _ in 0..12 {
                if focused(&window)? {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
    }
    if !focused(&window)? {
        *slot = None;
        return Err("窗口已失去焦点".into());
    }
    if mode == "move" {
        #[cfg(windows)]
        if let Some(id) = session {
            sample.swipe = windows::take(id);
        }
        let cursor_pos = cursor(&window)?;
        let (delta, recenter) = slot
            .as_mut()
            .and_then(|capture| capture.sample(cursor_pos))
            .ok_or("请重新进入跨屏控制")?;
        [sample.x, sample.y] = delta;
        if !recenter {
            return Ok(sample);
        }
    } else if mode != "enter" && mode != "return" {
        return Err("鼠标操作无效".into());
    }
    *slot = None;
    let scale = window
        .primary_monitor()
        .map_err(fail)?
        .ok_or("没有主屏幕")?
        .scale_factor();
    let k = ratio(scale, window.scale_factor().map_err(fail)?);
    let origin = window.inner_position().map_err(fail)?;
    if mode == "return" {
        let [x, y] = target.ok_or("缺少返回位置")?;
        window
            .set_cursor_position(PhysicalPosition::new(
                window_offset(x, origin.x, k),
                window_offset(y, origin.y, k),
            ))
            .map_err(fail)?;
        return Ok(sample);
    }
    let size = window.inner_size().map_err(fail)?;
    let half = [(size.width / 2) as i32, (size.height / 2) as i32];
    let mut capture = Capture::new([origin.x, origin.y], half, k);
    window
        .set_cursor_position(PhysicalPosition::new(half[0], half[1]))
        .map_err(fail)?;
    for attempt in 0..=8 {
        if attempt != 0 {
            tokio::time::sleep(Duration::from_millis(8)).await;
            if !focused(&window)? {
                return Err("窗口已失去焦点".into());
            }
        }
        if capture.land(cursor(&window)?) {
            *slot = Some(capture);
            return Ok(sample);
        }
    }
    Err("鼠标未能移入控制窗口，请将窗口移至屏幕内并检查系统权限。".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn fallback_is_limited_to_an_unavailable_keyboard_probe() {
        let nonce = uuid::Uuid::new_v4().to_string();
        let response = |code: u16| {
            Ok(reqwest::Response::from(
                tauri::http::Response::builder().status(code).body(nonce.clone()).unwrap(),
            ))
        };
        for code in [403, 404, 405] {
            assert_eq!(mouse_reply(response(code), "keyboard", true).await.unwrap(), None);
            assert!(mouse_reply(response(code), "keyboard", false).await.is_err());
            assert!(mouse_reply(response(code), "typing", true).await.is_err());
            assert!(mouse_reply(response(code), "pointer", true).await.is_err());
        }
        for code in [410, 500, 503] {
            assert!(mouse_reply(response(code), "keyboard", true).await.is_err());
        }
        assert_eq!(mouse_reply(response(200), "keyboard", true).await.unwrap(), Some(nonce));
    }

    #[derive(Default)]
    struct MockMouse {
        pos: (i32, i32),
        presses: Vec<Direction>,
        moves: usize,
        keys: Vec<(enigo::Key, Direction)>,
        scroll: i32,
        horizontal: i32,
    }
    impl Mouse for MockMouse {
        fn main_display(&self) -> enigo::InputResult<(i32, i32)> {
            Ok((1920, 1080))
        }
        fn location(&self) -> enigo::InputResult<(i32, i32)> {
            Ok(self.pos)
        }
        fn move_mouse(&mut self, x: i32, y: i32, _: Coordinate) -> enigo::InputResult<()> {
            self.moves += 1;
            self.pos = (x, y);
            Ok(())
        }
        fn button(&mut self, _: Button, d: Direction) -> enigo::InputResult<()> {
            self.presses.push(d);
            Ok(())
        }
        fn scroll(&mut self, n: i32, axis: Axis) -> enigo::InputResult<()> {
            match axis {
                Axis::Horizontal => self.horizontal += n,
                Axis::Vertical => self.scroll += n,
            }
            Ok(())
        }
    }

    impl enigo::Keyboard for MockMouse {
        fn fast_text(&mut self, _: &str) -> enigo::InputResult<Option<()>> {
            unreachable!()
        }
        fn raw(&mut self, _: u16, _: Direction) -> enigo::InputResult<()> {
            unreachable!()
        }
        fn key(&mut self, key: enigo::Key, direction: Direction) -> enigo::InputResult<()> {
            self.keys.push((key, direction));
            Ok(())
        }
    }

    #[test]
    fn old_packets_and_unknown_gestures_are_safe_and_stationary_frames_do_not_move_the_mouse() {
        use gesture::{Gesture, Phase};
        let mut mouse = MockMouse::default();
        let mut last = None;
        let mut p: Packet =
            serde_json::from_str(r#"{"x":100,"y":50,"wheel":0,"buttons":0}"#).unwrap();
        assert!(p.gesture.is_none() && p.pixels.is_none() && !p.gesture_keys);
        assert!(serde_json::to_value(&p).unwrap().get("gesture").is_none());
        apply(&mut mouse, &mut 0, &mut last, &p, false).unwrap();
        p.gesture = Some(Gesture::Zoom {
            phase: Phase::Change,
            delta: 0.02,
        });
        for _ in 0..50 {
            apply(&mut mouse, &mut 0, &mut last, &p, false).unwrap();
        }
        assert_eq!(mouse.moves, 1);
        p.x += 500;
        apply(&mut mouse, &mut 0, &mut last, &p, false).unwrap();
        assert_eq!(mouse.moves, 2);
        let unknown: Gesture = serde_json::from_str(r#"{"kind":"newGesture","value":5}"#).unwrap();
        assert!(unknown.bounded().is_none());
        assert!(
            Gesture::Dock {
                phase: Phase::End,
                motion: 7,
                progress: 1.,
                velocity: 1.
            }
            .bounded()
            .is_none()
        );
        assert!(
            Gesture::Zoom {
                phase: Phase::Change,
                delta: f64::NAN
            }
            .bounded()
            .is_none()
        );
    }

    #[test]
    fn mac_swipe_direction_and_shortcuts_match_across_system_versions() {
        use enigo::Key;
        use gesture::{Gesture, Phase, Swipe, dock_frame};
        for (modern, motion, offset, action, key) in [
            (false, 2, -0.5, Swipe::Overview, Key::UpArrow),
            (true, 2, 0.5, Swipe::Overview, Key::UpArrow),
            (true, 2, -0.5, Swipe::AppWindows, Key::DownArrow),
            (true, 1, -0.5, Swipe::SpaceLeft, Key::LeftArrow),
            (true, 1, 0.5, Swipe::SpaceRight, Key::RightArrow),
        ] {
            let Gesture::Dock {
                progress, velocity, ..
            } = dock_frame(Phase::End, motion, offset, offset * 2., modern)
            else {
                unreachable!()
            };
            assert_eq!(Swipe::dock(motion, progress), Some(action));
            assert_eq!(velocity, progress * 2.);
            let mut device = MockMouse::default();
            action.perform(&mut device, true);
            assert_eq!(
                device.keys,
                [
                    (Key::Control, Direction::Press),
                    (key, Direction::Click),
                    (Key::Control, Direction::Release),
                ]
            );
        }
    }

    #[test]
    fn edge_commits_only_the_current_completed_mac_swipe() {
        use gesture::{DockSwipe, Phase::*, Swipe, dock_frame};
        let mut swipe = DockSwipe::default();
        let mut send = |phase, motion, p| swipe.update(dock_frame(phase, motion, p, 0., false));
        assert_eq!(send(End, 1, 0.6), None);
        assert_eq!(send(Begin, 1, 0.), None);
        assert_eq!(send(Change, 1, 0.6), None);
        assert_eq!(send(End, 1, 0.), Some(Swipe::SpaceRight));
        assert_eq!(send(End, 1, 0.6), None);
        assert_eq!(send(Change, 2, -0.8), None);
        assert_eq!(send(Cancel, 2, -0.8), None);
        assert_eq!(send(End, 2, -0.8), None);
        assert_eq!(send(Begin, 2, -0.8), None);
        assert_eq!(send(End, 1, 0.), None);
        assert_eq!(send(Change, 2, -0.7), None);
        assert_eq!(send(End, 2, 0.), Some(Swipe::Overview));
    }

    #[test]
    fn precision_swipes_only_send_bounded_actions_with_keyboard_consent() {
        use enigo::Key;
        let mut device = MockMouse::default();
        let mut player = gesture::Playback::default();
        for (action, expected) in [
            ("spaceRight", Key::RightArrow),
            ("spaceLeft", Key::LeftArrow),
            ("nextApp", Key::Tab),
            ("previousApp", Key::Tab),
        ] {
            let swipe: gesture::Gesture = serde_json::from_value(serde_json::json!({
                "kind":"swipe", "action":action
            }))
            .unwrap();
            player.apply(&mut device, swipe, false);
            assert!(device.keys.is_empty());
            player.apply(&mut device, swipe, true);
            assert!(
                device.keys.contains(&(expected, Direction::Click)),
                "{action}"
            );
            device.keys.clear();
        }
        let invalid = serde_json::from_str(r#"{"kind":"swipe","action":"arbitrary"}"#).unwrap();
        player.apply(&mut device, invalid, true);
        assert!(device.keys.is_empty());
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn dock_end_without_progress_uses_last_change_once_and_honors_cancel() {
        use gesture::{Gesture, Phase::*};
        let mut mouse = MockMouse::default();
        let mut player = gesture::Playback::default();
        let dock = |phase, progress| Gesture::Dock {
            phase,
            motion: 2,
            progress,
            velocity: 0.,
        };
        for g in [
            dock(Begin, 0.),
            dock(Change, -0.6),
            dock(End, 0.),
            dock(End, 0.),
        ] {
            player.apply(&mut mouse, g, true);
        }
        assert_eq!(
            mouse.keys,
            [
                (enigo::Key::Meta, Direction::Press),
                (enigo::Key::Tab, Direction::Click),
                (enigo::Key::Meta, Direction::Release),
            ]
        );
        mouse.keys.clear();
        for g in [
            dock(Begin, 0.),
            dock(Change, -0.6),
            dock(Change, 0.),
            dock(End, 0.),
            dock(Begin, 0.),
            dock(Change, 0.5),
            dock(Cancel, 0.),
            dock(End, 0.),
        ] {
            player.apply(&mut mouse, g, true);
        }
        assert!(mouse.keys.is_empty());
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn shortcut_fallback_respects_consent_and_commits_only_completed_swipes() {
        use enigo::Key;
        use gesture::{Gesture, Phase::*};
        let mut m = MockMouse::default();
        let mut player = gesture::Playback::default();
        let zoom = |phase, delta| Gesture::Zoom { phase, delta };
        let dock = |phase, progress| Gesture::Dock {
            phase,
            motion: 1,
            progress,
            velocity: 0.,
        };
        for g in [
            zoom(Begin, 0.),
            zoom(Change, 0.3),
            zoom(End, 0.),
            Gesture::SmartZoom,
            dock(Begin, 0.),
            dock(End, -0.7),
        ] {
            player.apply(&mut m, g, false);
        }
        assert!(m.keys.is_empty());
        assert_eq!(m.scroll, 0);
        for g in [
            zoom(Begin, 0.),
            zoom(Change, 0.08),
            zoom(Change, 0.08),
            zoom(End, 0.),
        ] {
            player.apply(&mut m, g, true);
        }
        assert_eq!(m.scroll, -1);
        assert_eq!(
            m.keys,
            [
                (Key::Control, Direction::Press),
                (Key::Control, Direction::Release)
            ]
        );
        m.keys.clear();
        for g in [
            dock(Begin, 0.),
            dock(Cancel, -0.7),
            dock(Begin, 0.),
            dock(End, 0.02),
            dock(Begin, 0.),
            Gesture::Cancel,
            dock(End, 0.9),
        ] {
            player.apply(&mut m, g, true);
        }
        assert!(player.deadline().is_none());
        assert!(m.keys.is_empty());
        player.apply(&mut m, dock(Begin, 0.), true);
        assert!(player.deadline().is_some());
        player.apply(&mut m, dock(Change, -0.6), true);
        player.apply(&mut m, dock(End, -0.7), true);
        assert_eq!(
            m.keys,
            [
                (Key::Control, Direction::Press),
                (Key::Meta, Direction::Press),
                (Key::LeftArrow, Direction::Click),
                (Key::Meta, Direction::Release),
                (Key::Control, Direction::Release)
            ]
        );
        assert!(player.deadline().is_none());
    }

    #[tokio::test]
    async fn receiver_wakes_for_input_and_revocation_wins_over_queued_input() {
        let (tx, mut lease) = watch::channel(Instant::now());
        let (send, mut inbox) = tokio::sync::mpsc::channel(2);
        let (packet, ()) = tokio::join!(next_input(&mut lease, &mut inbox, None), async {
            tokio::task::yield_now().await;
            tx.send(Instant::now()).unwrap();
            send.send(1).await.unwrap();
        });
        assert_eq!(packet, Some(1));
        send.send(2).await.unwrap();
        drop(tx);
        assert_eq!(next_input(&mut lease, &mut inbox, None).await, None);
        assert_eq!(inbox.try_recv(), Ok(2));
    }

    #[tokio::test]
    async fn native_worker_wakes_on_input_and_exits_on_stop_without_another_packet() {
        let (tx, mut lease) = watch::channel(Instant::now());
        let (send, mut inbox) = tokio::sync::mpsc::channel(1);
        let (received, ack) = tokio::sync::oneshot::channel();
        let runtime = tokio::runtime::Handle::current();
        let worker = std::thread::spawn(move || {
            let value = runtime.block_on(next_input(&mut lease, &mut inbox, None));
            received.send(value).unwrap();
            runtime.block_on(next_input(&mut lease, &mut inbox, None))
        });
        send.send(42).await.unwrap();
        assert_eq!(ack.await.unwrap(), Some(42));
        drop(tx);
        assert_eq!(worker.join().unwrap(), None);
    }

    #[tokio::test]
    async fn expired_lease_and_stale_drag_never_apply_buffered_motion() {
        let (_tx, mut lease) = watch::channel(Instant::now() - LEASE);
        let (send, mut inbox) = tokio::sync::mpsc::channel(1);
        send.send(1).await.unwrap();
        assert_eq!(next_input(&mut lease, &mut inbox, None).await, None);
        let (_tx, mut lease) = watch::channel(Instant::now());
        let drag = Instant::now() - DRAG_TIMEOUT;
        assert_eq!(next_input(&mut lease, &mut inbox, Some(drag)).await, None);
        assert_eq!(inbox.try_recv(), Ok(1));
    }

    #[test]
    fn maps_edges_and_only_changes_buttons_once() {
        let mut m = MockMouse::default();
        let mut held = 0;
        for buttons in [1, 1, 0] {
            apply(
                &mut m,
                &mut held,
                &mut None,
                &Packet {
                    x: 65535,
                    y: 0,
                    buttons,
                    wheel: 1,
                    horizontal: -2,
                    stroke: None,
                    gesture: None,
                    pixels: None,
                    gesture_keys: false,
                },
                false,
            )
            .unwrap();
        }
        assert_eq!(m.pos, (1919, 0));
        assert_eq!(m.presses, [Direction::Press, Direction::Release]);
        assert_eq!(m.scroll, 3);
        assert_eq!(m.horizontal, -6);
        assert_eq!(held, 0);
    }

    #[test]
    fn keyboard_only_grant_ignores_all_remote_pointer_fields() {
        let mut m = MockMouse::default();
        let mut held = 0;
        let packet = Packet {
            x: 65535,
            y: 65535,
            buttons: 7,
            wheel: 8,
            horizontal: -8,
            stroke: None,
            gesture: None,
            pixels: None,
            gesture_keys: false,
        };
        apply(&mut m, &mut held, &mut None, &packet, true).unwrap();
        assert_eq!(m.pos, (0, 0));
        assert!(m.presses.is_empty());
        assert_eq!((held, m.scroll, m.horizontal), (0, 0, 0));
    }

    #[test]
    fn encrypted_gesture_packet_fits_the_existing_lan_limit() {
        let key = pointer_cipher(&[7; 32]);
        let challenge = uuid::Uuid::new_v4().to_string();
        let packet = Packet {
            x: 65535,
            y: 65535,
            buttons: 7,
            wheel: -8,
            horizontal: -8,
            pixels: Some([-320, 320]),
            gesture: Some(gesture::Gesture::Dock {
                phase: gesture::Phase::Change,
                motion: 2,
                progress: -0.12345678912345678,
                velocity: -98.12345678912345,
            }),
            gesture_keys: true,
            stroke: None,
        };
        let json = serde_json::to_string(&(&challenge, &packet)).unwrap();
        let mut sealed = seal(&key, json).unwrap();
        assert!(sealed.len() <= 512);
        let (nonce, decoded): (String, Packet) =
            serde_json::from_str(&open(&key, &mut sealed).unwrap()).unwrap();
        assert_eq!(nonce, challenge);
        assert!(matches!(
            decoded.gesture,
            Some(gesture::Gesture::Dock { motion: 2, .. })
        ));
        assert!(decoded.gesture_keys);
        assert_eq!(decoded.pixels, packet.pixels);
    }

    #[test]
    fn rejects_screen_frames_and_modified_packets() {
        let key = pointer_cipher(&[4; 32]);
        let mut data = seal(&key, "mouse".into()).unwrap();
        assert!(open(&cipher(&[4; 32]), &mut data.clone()).is_err());
        assert_eq!(open(&key, &mut data.clone()).unwrap(), "mouse");
        data[0] ^= 1;
        assert!(open(&key, &mut data).is_err());
    }
}
