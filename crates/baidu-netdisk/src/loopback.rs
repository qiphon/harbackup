//! System-browser callback for Baidu's fixed loopback OAuth flow.

use axum::{
    Router,
    extract::{OriginalUri, State},
    http::{HeaderMap, StatusCode, header},
    routing::get,
};
use std::{io, time::Duration};
use tokio::{
    net::TcpListener,
    sync::{mpsc, oneshot},
};
use url::Url;

const HOST: &str = "127.0.0.1";
const PORT: u16 = 8787;
const PATH: &str = "/oauth/callback";

pub fn redirect_uri() -> String {
    format!("http://{HOST}:{PORT}{PATH}")
}

#[derive(Clone)]
struct Callback {
    authority: String,
    nonce: String,
    sender: mpsc::Sender<Url>,
}

async fn accept(
    State(callback): State<Callback>,
    headers: HeaderMap,
    OriginalUri(uri): OriginalUri,
) -> (
    StatusCode,
    [(header::HeaderName, &'static str); 2],
    &'static str,
) {
    let accepted = if headers
        .get(header::HOST)
        .and_then(|host| host.to_str().ok())
        == Some(&callback.authority)
    {
        receive(&callback, uri.query())
    } else {
        false
    };
    let headers = [
        (header::CACHE_CONTROL, "no-store"),
        (header::REFERRER_POLICY, "no-referrer"),
    ];
    if accepted {
        (
            StatusCode::OK,
            headers,
            "已收到百度授权结果，可以返回 AutoBackup。",
        )
    } else {
        (
            StatusCode::BAD_REQUEST,
            headers,
            "授权请求无效或已结束，请返回 AutoBackup。",
        )
    }
}

fn receive(callback: &Callback, query: Option<&str>) -> bool {
    let Some(query) = query else {
        return false;
    };
    let Ok(mut url) = Url::parse(&format!("http://{}{PATH}", callback.authority)) else {
        return false;
    };
    url.set_query(Some(query));
    let mut states = url.query_pairs().filter(|(name, _)| name == "state");
    if !states
        .next()
        .is_some_and(|(_, state)| state == callback.nonce)
        || states.next().is_some()
    {
        return false;
    }
    callback.sender.try_send(url).is_ok()
}

pub struct Listener {
    socket: TcpListener,
    nonce: String,
}

impl Listener {
    pub async fn bind(nonce: String) -> io::Result<Self> {
        let socket = TcpListener::bind((HOST, PORT)).await?;
        Ok(Self { socket, nonce })
    }

    /// Dropping the returned sender closes the server. No listener survives its OAuth attempt.
    pub fn start(self, ttl: Duration) -> io::Result<(oneshot::Sender<()>, mpsc::Receiver<Url>)> {
        let authority = self.socket.local_addr()?.to_string();
        let (sender, receiver) = mpsc::channel(1);
        let (stop, stopped) = oneshot::channel();
        let router = Router::new().route(PATH, get(accept)).with_state(Callback {
            authority,
            nonce: self.nonce,
            sender,
        });
        tokio::spawn(async move {
            let _ = axum::serve(self.socket, router)
                .with_graceful_shutdown(async move {
                    tokio::select! {
                        _ = stopped => {},
                        _ = tokio::time::sleep(ttl) => {},
                    }
                })
                .await;
        });
        Ok((stop, receiver))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn accepts_only_the_current_attempt() {
        let socket = TcpListener::bind((HOST, 0)).await.unwrap();
        let authority = socket.local_addr().unwrap().to_string();
        let (stop, mut callbacks) = Listener {
            socket,
            nonce: "active".into(),
        }
        .start(Duration::from_secs(5))
        .unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        for query in [
            "code=123",
            "code=123&state=stale",
            "code=123&state=active&state=active",
        ] {
            assert_eq!(
                client
                    .get(format!("http://{authority}{PATH}?{query}"))
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::BAD_REQUEST
            );
        }
        assert!(callbacks.try_recv().is_err());
        assert_eq!(
            client
                .get(format!("http://{authority}{PATH}?code=123&state=active"))
                .header(header::HOST, "unexpected.example")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            client
                .get(format!("http://{authority}{PATH}?code=a%2Bb&state=active"))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        let url = callbacks.recv().await.unwrap();
        assert_eq!(
            url.query_pairs().find(|(key, _)| key == "code").unwrap().1,
            "a+b"
        );
        drop(stop);
        assert!(
            tokio::time::timeout(Duration::from_secs(2), callbacks.recv())
                .await
                .unwrap()
                .is_none()
        );
    }
}
