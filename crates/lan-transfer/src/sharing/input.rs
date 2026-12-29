//! Ordered input on the existing paired connection. A file-transfer token alone
//! grants no control. The owner must keep an inbox open for this exact peer.
use super::Sharing;
use crate::{HttpError, Receiver, authorized, invite_url};
use axum::{
    body::Bytes,
    extract::{ConnectInfo, Path, State},
    http::StatusCode,
};
use ring::{
    aead::{Aad, CHACHA20_POLY1305, LessSafeKey, Nonce, UnboundKey},
    hmac,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use std::{
    net::SocketAddr,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::{Mutex, mpsc, oneshot};

pub(crate) const MAX_PACKET: usize = 16 * 1024;
const NO_ACCESS: HttpError = (StatusCode::FORBIDDEN, "未授权键鼠控制");
const STALE: HttpError = (StatusCode::CONFLICT, "键鼠会话已失效");
const TIMEOUT: Duration = Duration::from_millis(1500);

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
pub enum InputEvent {
    Move {
        dx: i32,
        dy: i32,
    },
    Point {
        x: u16,
        y: u16,
    },
    Button {
        button: u8,
        down: bool,
    },
    Scroll {
        dx: i32,
        dy: i32,
    },
    Key {
        code: String,
        down: bool,
        mods: Option<u8>,
        #[serde(default)]
        swap: bool,
    },
    Text {
        text: String,
    },
    Action {
        name: String,
    },
    Reset,
}

fn validate(events: &[InputEvent]) -> Result<(), String> {
    use InputEvent::*;
    if events.len() > 64
        || !events.iter().all(|e| match e {
            Move { dx, dy } => dx.unsigned_abs().max(dy.unsigned_abs()) <= 8192,
            Scroll { dx, dy } => dx.unsigned_abs().max(dy.unsigned_abs()) <= 100,
            Point { .. } | Reset => true,
            Button { button, .. } => *button <= 4,
            Key { code, mods, .. } => {
                (1..=32).contains(&code.len())
                    && code.bytes().all(|b| b.is_ascii_alphanumeric())
                    && mods.unwrap_or(0) <= 15
            }
            Text { text } => (1..=1024).contains(&text.len()) && !text.contains('\0'),
            Action { name } => matches!(
                name.as_str(),
                "back" | "home" | "recents" | "notifications" | "quickSettings" | "prevApp"
                    | "spaceLeft" | "spaceRight" | "overview" | "appWindows" | "desktop" | "launcher"
            ),
        })
    {
        return Err("无效的键鼠事件。".into());
    }
    Ok(())
}

// Separate from screen traffic and from the reverse direction. The receiver
// issues a one-use challenge for each batch, including empty keepalives.
type Challenge = [u8; 16];
fn cipher(key: &[u8; 32], destination: &str) -> LessSafeKey {
    let root = hmac::Key::new(hmac::HMAC_SHA256, key);
    let tag = hmac::sign(
        &root,
        format!("autobackup/input/v1/{destination}").as_bytes(),
    );
    LessSafeKey::new(
        UnboundKey::new(&CHACHA20_POLY1305, tag.as_ref()).expect("SHA256 output is 32 bytes"),
    )
}

pub(crate) fn seal(
    key: &[u8; 32],
    destination: &str,
    challenge: &Challenge,
    events: &[InputEvent],
) -> Result<Vec<u8>, String> {
    validate(events)?;
    let mut bytes = serde_json::to_vec(events).map_err(|_| "键鼠事件无效。")?;
    if bytes.len() + 28 > MAX_PACKET {
        return Err("键鼠数据过大。".into());
    }
    let mut nonce = [0; 12];
    SystemRandom::new()
        .fill(&mut nonce)
        .map_err(|_| "无法初始化键鼠加密。")?;
    cipher(key, destination)
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(challenge),
            &mut bytes,
        )
        .map_err(|_| "键鼠加密失败。")?;
    bytes.extend_from_slice(&nonce);
    Ok(bytes)
}

fn open(
    key: &[u8; 32],
    destination: &str,
    challenge: &Challenge,
    packet: &[u8],
) -> Result<Vec<InputEvent>, HttpError> {
    if !(28..=MAX_PACKET).contains(&packet.len()) {
        return Err(STALE);
    }
    let (data, nonce) = packet.split_at(packet.len() - 12);
    let mut data = data.to_vec();
    let plain = cipher(key, destination)
        .open_in_place(
            Nonce::try_assume_unique_for_key(nonce).map_err(|_| STALE)?,
            Aad::from(challenge),
            &mut data,
        )
        .map_err(|_| STALE)?;
    let events: Vec<InputEvent> = serde_json::from_slice(plain).map_err(|_| STALE)?;
    validate(&events).map_err(|_| STALE)?;
    Ok(events)
}

pub struct Delivery {
    pub events: Vec<InputEvent>,
    ack: oneshot::Sender<bool>,
}
impl Delivery {
    pub fn cancelled(&self) -> bool {
        self.ack.is_closed()
    }
    pub fn finish(self, success: bool) {
        let _ = self.ack.send(success);
    }
}

struct Grant {
    challenge: Challenge,
    issued: Instant,
    inbox: mpsc::Sender<Delivery>,
}

#[derive(Default)]
pub(super) struct Channel {
    grant: Option<Grant>,
    outgoing: Arc<Mutex<Option<(Instant, Challenge)>>>,
}

impl Sharing {
    pub async fn allow_remote_input(&self, link: &str) -> Result<mpsc::Receiver<Delivery>, String> {
        let mut peers = self.peers.lock().await;
        let peer = peers
            .get_mut(link)
            .filter(|p| p.missed == 0)
            .ok_or("请先连接设备。")?;
        let (inbox, rx) = mpsc::channel(1);
        peer.input.grant = Some(Grant {
            challenge: *uuid::Uuid::new_v4().as_bytes(),
            issued: Instant::now(),
            inbox,
        });
        Ok(rx)
    }

    pub async fn send_input(&self, link: &str, events: &[InputEvent]) -> Result<(), String> {
        let (key, outgoing) = {
            let peers = self.peers.lock().await;
            let peer = peers
                .get(link)
                .filter(|p| p.missed == 0)
                .ok_or("请先连接设备。")?;
            (peer.key, peer.input.outgoing.clone())
        };
        let mut next = outgoing.lock().await;
        let http = self.client()?;
        let url = format!("{link}/input");
        let challenge = match next.take() {
            Some((time, value)) if time.elapsed() < Duration::from_secs(1) => value,
            _ => read_challenge(http.get(&url)).await?,
        };
        let body = seal(&key, link, &challenge, events)?;
        let next_challenge = read_challenge(http.put(url).body(body)).await?;
        *next = Some((Instant::now(), next_challenge));
        Ok(())
    }
}

async fn read_challenge(req: reqwest::RequestBuilder) -> Result<Challenge, String> {
    let mut response = req
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|_| "键鼠连接中断，请重新连接。")?;
    if !response.status().is_success() {
        return Err("请确认对方已升级并允许本机控制键鼠。".into());
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "键鼠连接中断。")? {
        if data.len() + chunk.len() > 16 {
            return Err("键鼠响应无效。".into());
        }
        data.extend_from_slice(&chunk);
    }
    data.try_into().map_err(|_| "键鼠响应无效。".into())
}

fn grant<'a>(
    peers: &'a mut std::collections::HashMap<String, super::Peer>,
    token: &str,
    source: SocketAddr,
) -> Result<(&'a mut Grant, [u8; 32]), HttpError> {
    let peer = peers
        .values_mut()
        .find(|p| p.grant == token)
        .ok_or(NO_ACCESS)?;
    let url = invite_url(&peer.device.link).ok_or(NO_ACCESS)?;
    if url.host_str() != Some(&source.ip().to_string()) {
        return Err(NO_ACCESS);
    }
    let grant = peer
        .input
        .grant
        .as_mut()
        .filter(|g| !g.inbox.is_closed())
        .ok_or(NO_ACCESS)?;
    Ok((grant, peer.key))
}

pub(crate) async fn challenge(
    State(receiver): State<Receiver>,
    ConnectInfo(source): ConnectInfo<SocketAddr>,
    Path(token): Path<String>,
) -> Result<impl axum::response::IntoResponse, HttpError> {
    authorized(&receiver, &receiver.token)?;
    let sharing = receiver.sharing.as_ref().ok_or(NO_ACCESS)?;
    let mut peers = sharing.peers.lock().await;
    let (grant, _) = grant(&mut peers, &token, source)?;
    grant.challenge = *uuid::Uuid::new_v4().as_bytes();
    grant.issued = Instant::now();
    Ok(([("cache-control", "no-store")], grant.challenge.to_vec()))
}

pub(crate) async fn receive(
    State(receiver): State<Receiver>,
    ConnectInfo(source): ConnectInfo<SocketAddr>,
    Path(token): Path<String>,
    packet: Bytes,
) -> Result<Vec<u8>, HttpError> {
    authorized(&receiver, &receiver.token)?;
    let sharing = receiver.sharing.as_ref().ok_or(NO_ACCESS)?;
    let (done, next) = {
        let mut peers = sharing.peers.lock().await;
        let (grant, key) = grant(&mut peers, &token, source)?;
        if grant.issued.elapsed() > Duration::from_secs(3) {
            return Err(STALE);
        }
        let events = open(&key, &sharing.issue(&token).link, &grant.challenge, &packet)?;
        let (ack, done) = oneshot::channel();
        grant
            .inbox
            .try_send(Delivery { events, ack })
            .map_err(|_| STALE)?;
        grant.challenge = *uuid::Uuid::new_v4().as_bytes();
        grant.issued = Instant::now();
        (done, grant.challenge)
    };
    if matches!(tokio::time::timeout(TIMEOUT, done).await, Ok(Ok(true))) {
        Ok(next.to_vec())
    } else {
        Err(STALE)
    }
}

#[cfg(test)]
mod tests;
