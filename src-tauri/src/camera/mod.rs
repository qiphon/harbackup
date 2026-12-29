//! One local, user-initiated camera preview. No HTTP listener, file cache or
//! credentials in the player URL. The webview pulls one access unit at a time.
mod discovery;
#[cfg(test)]
mod fixture;
mod onvif;

use futures_util::StreamExt;
use retina::{
    client::{Credentials, Demuxed, Session, SessionOptions, SetupOptions, TeardownPolicy},
    codec::{CodecItem, FrameFormat, ParametersRef},
};
use roxmltree::{Document, ParsingOptions};
use std::{
    net::Ipv4Addr,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{State, WebviewWindow, ipc::Response};
use tokio::{
    sync::{Mutex as AsyncMutex, mpsc},
    time::timeout,
};
use url::Url;
use uuid::Uuid;

const ADDRESS: &str = "请输入内网 IPv4 地址的 ONVIF 或 RTSP 链接，账号密码请分开填写。";
const OFFLINE: &str = "视频流已断开，请检查摄像头和网络后重试。";
const STOPPED: &str = "播放已停止。";

fn main_only(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("只能从主窗口预览摄像头。".into());
    }
    Ok(())
}

fn xml(data: &str) -> Result<Document<'_>, String> {
    Document::parse_with_options(
        data.trim(),
        ParsingOptions {
            nodes_limit: 16_384,
            ..Default::default()
        },
    )
    .map_err(|_| "无法读取摄像头的 ONVIF 回复。".into())
}

#[cfg(target_os = "android")]
async fn request_lan(window: &WebviewWindow) -> Result<(), String> {
    use tauri::Manager;
    // The user can open this panel without turning on peer sharing first.
    let permission: serde_json::Value =
        crate::lan_sharing::native(window.app_handle(), "requestLan", ()).await?;
    if permission["granted"].as_bool() != Some(true) {
        return Err("请允许局域网访问后再连接摄像头。".into());
    }
    Ok(())
}

// Require literal private addresses at every hop. An ONVIF response must
// never redirect credentials to another device (including via a DNS name).
fn endpoint(value: &str, expected: Option<Ipv4Addr>) -> Result<(Url, Ipv4Addr), String> {
    if value.len() > 2048 || value.chars().any(char::is_control) {
        return Err(ADDRESS.into());
    }
    let url = Url::parse(value.trim()).map_err(|_| ADDRESS)?;
    let ip: Ipv4Addr = url
        .host_str()
        .ok_or(ADDRESS)?
        .parse()
        .map_err(|_| ADDRESS)?;
    if !ip.is_private()
        || expected.is_some_and(|v| v != ip)
        || !matches!(url.scheme(), "rtsp" | "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port() == Some(0)
        || url.fragment().is_some()
    {
        return Err(ADDRESS.into());
    }
    Ok((url, ip))
}

async fn connect(url: Url, creds: Option<Credentials>) -> Result<Demuxed, String> {
    let options = SessionOptions::default()
        // End interleaved media by closing the socket. Do not reconnect to
        // a server-provided Content-Base URL for background teardown.
        .teardown(TeardownPolicy::Never)
        .creds(creds)
        .max_message_size(512 * 1024);
    let mut session = Session::describe(url, options)
        .await
        .map_err(|_| "无法打开 RTSP，请检查视频流地址、账号和密码。")?;
    let index = session
        .streams()
        .iter()
        .position(|s| s.media() == "video" && matches!(s.encoding_name(), "h264" | "h265"))
        .ok_or("没有可播放的视频轨道，请在摄像头设置中开启 H.264。")?;
    // Interleaved TCP avoids opening incoming UDP ports. SIMPLE inserts
    // parameter sets on keyframes as required by WebCodecs Annex B input.
    session
        .setup(
            index,
            SetupOptions::default().frame_format(FrameFormat::SIMPLE),
        )
        .await
        .map_err(|_| "无法建立 RTSP 播放会话，请确认摄像头支持 TCP 传输。")?;
    session
        .play(Default::default())
        .await
        .map_err(|_| OFFLINE)?
        .demuxed()
        .map_err(|_| OFFLINE.into())
}

async fn next_frame(stream: &mut Demuxed, first: bool) -> Result<Vec<u8>, String> {
    while let Some(item) = stream.next().await {
        let CodecItem::VideoFrame(frame) = item.map_err(|_| OFFLINE)? else {
            continue;
        };
        let key = frame.is_random_access_point();
        if first && !key {
            continue;
        }
        let codec = if key {
            let Some(ParametersRef::Video(params)) =
                stream.streams()[frame.stream_id()].parameters()
            else {
                continue;
            };
            params.rfc6381_codec()
        } else {
            ""
        };
        let micros = (frame.timestamp().elapsed_secs() * 1_000_000.0) as i64;
        if frame.data().len() > 8 * 1024 * 1024 || codec.len() > 255 {
            return Err("视频帧过大，请切换至低码率视频流。".into());
        }
        // [codec length, zero for delta][timestamp us, LE i64][codec][Annex B].
        let mut packet = Vec::with_capacity(9 + codec.len() + frame.data().len());
        packet.push(codec.len() as u8);
        packet.extend_from_slice(&micros.to_le_bytes());
        packet.extend_from_slice(codec.as_bytes());
        packet.extend_from_slice(frame.data());
        return Ok(packet);
    }
    Err(OFFLINE.into())
}

type Packet = Result<Vec<u8>, String>;

async fn play(
    url: Url,
    ip: Ipv4Addr,
    creds: Option<Credentials>,
    tx: &mpsc::Sender<Packet>,
) -> Result<(), String> {
    let mut stream = timeout(Duration::from_secs(20), async {
        let stream = if url.scheme() == "rtsp" {
            url
        } else {
            onvif::resolve(url, ip, creds.as_ref()).await?
        };
        connect(stream, creds).await
    })
    .await
    .map_err(|_| "连接摄像头超时，请检查地址和网络。")??;
    let mut first = true;
    loop {
        let packet = timeout(Duration::from_secs(12), next_frame(&mut stream, first))
            .await
            .map_err(|_| "等待画面超时，请检查摄像头的视频流配置。")??;
        first = false;
        // A suspended/reloaded webview cannot accumulate unbounded frames
        // or leave the camera connected indefinitely.
        if !matches!(
            timeout(Duration::from_secs(4), tx.send(Ok(packet))).await,
            Ok(Ok(()))
        ) {
            return Ok(());
        }
    }
}

struct Live {
    id: String,
    frames: Arc<AsyncMutex<mpsc::Receiver<Packet>>>,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Live {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[derive(Default)]
pub struct Preview(Mutex<Option<Live>>);

#[tauri::command]
pub async fn camera_discover(
    window: WebviewWindow,
    local_ip: Option<Ipv4Addr>,
) -> Result<Vec<discovery::Camera>, String> {
    main_only(&window)?;
    #[cfg(target_os = "android")]
    request_lan(&window).await?;
    discovery::discover(local_ip).await
}

#[tauri::command]
pub async fn camera_open(
    window: WebviewWindow,
    state: State<'_, Preview>,
    address: String,
    username: String,
    password: String,
) -> Result<String, String> {
    main_only(&window)?;
    let (url, ip) = endpoint(&address, None)?;
    if username.len() > 256
        || password.len() > 1024
        || (username.is_empty() && !password.is_empty())
    {
        return Err("请检查摄像头账号和密码。".into());
    }
    #[cfg(target_os = "android")]
    request_lan(&window).await?;
    let creds = (!username.is_empty()).then_some(Credentials { username, password });
    let id = Uuid::new_v4().to_string();
    let (tx, rx) = mpsc::channel(2);
    let task = tokio::spawn(async move {
        if let Err(error) = play(url, ip, creds, &tx).await {
            let _ = tx.try_send(Err(error));
        }
    });
    *state.0.lock().map_err(|_| STOPPED)? = Some(Live {
        id: id.clone(),
        frames: Arc::new(AsyncMutex::new(rx)),
        task,
    });
    Ok(id)
}

#[tauri::command]
pub async fn camera_frame(
    window: WebviewWindow,
    state: State<'_, Preview>,
    id: String,
) -> Result<Response, String> {
    main_only(&window)?;
    let frames = state
        .0
        .lock()
        .map_err(|_| STOPPED)?
        .as_ref()
        .filter(|s| s.id == id)
        .ok_or(STOPPED)?
        .frames
        .clone();
    frames
        .lock()
        .await
        .recv()
        .await
        .ok_or(STOPPED)?
        .map(Response::new)
}

#[tauri::command]
pub fn camera_stop(
    window: WebviewWindow,
    state: State<'_, Preview>,
    id: String,
) -> Result<(), String> {
    main_only(&window)?;
    let mut active = state.0.lock().map_err(|_| STOPPED)?;
    if active.as_ref().is_some_and(|s| s.id == id) {
        *active = None;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn addresses_are_private_ipv4_only_and_never_include_userinfo() {
        for url in [
            "rtsp://user:pass@10.0.0.1/sub",
            "http://127.0.0.1",
            "http://169.254.169.254",
            "rtsp://camera.local:8554/",
            "https://example.org",
            "file:///video",
            "rtsp://[::1]",
            "rtsp://8.8.8.8:554/",
        ] {
            assert!(endpoint(url, None).is_err());
        }
        let (_, ip) = endpoint("http://192.168.2.9/onvif/device_service", None).unwrap();
        assert!(endpoint("rtsp://192.168.2.9:8554/stream?channel=1", Some(ip)).is_ok());
        assert!(endpoint("rtsp://192.168.2.10/stream", Some(ip)).is_err());
    }
}
