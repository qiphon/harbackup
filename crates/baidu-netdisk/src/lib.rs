//! Blocking Baidu Netdisk client. Call it from a worker thread.
mod directory;
pub use directory::backup_directory;
mod download;
pub use download::{DriveItem, DriveSource, playback::Playback};
pub mod loopback;
mod oauth;
mod ranges;
pub use ranges::parallel_download;
mod upload;

pub use oauth::{DEVICE_VERIFICATION_URL, DeviceCode, OAuthApp, Tokens};
pub use upload::{RemoteFile, UploadCheckpoint};

use reqwest::blocking::{Client, RequestBuilder, Response};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::time::Duration;
use thiserror::Error;
use url::Url;

#[derive(Debug, Error)]
pub enum Error {
    #[error("invalid input: {0}")]
    InvalidInput(&'static str),
    #[error("OAuth callback did not match the pending authorization")]
    InvalidCallback,
    #[error("Baidu OAuth rejected the request: {0}")]
    OAuth(&'static str),
    #[error("Baidu returned HTTP {0}")]
    Http(u16),
    #[error("Baidu request timed out")]
    Timeout,
    #[error("Baidu request failed")]
    Transport,
    #[error("Baidu {operation} returned error {code}")]
    Api { operation: &'static str, code: i64 },
    #[error("unexpected Baidu response: {0}")]
    Protocol(&'static str),
    #[error("Baidu upload session expired")]
    UploadSessionExpired,
    #[error("could not persist the upload checkpoint: {0}")]
    CheckpointIo(#[source] std::io::Error),
    #[error("could not read local file: {0}")]
    InputIo(#[from] std::io::Error),
}

pub struct BaiduClient {
    http: Client,
    oauth: Url,
    netdisk: Url,
    upload: Url,
}

impl BaiduClient {
    pub fn new() -> Result<Self, Error> {
        Self::with_endpoints(
            Url::parse("https://openapi.baidu.com").expect("valid OAuth endpoint"),
            Url::parse("https://pan.baidu.com").expect("valid Netdisk endpoint"),
            Url::parse("https://d.pcs.baidu.com").expect("valid upload endpoint"),
        )
    }

    /// Use production endpoints via `new`. Alternate endpoints are for controlled environments.
    pub fn with_endpoints(oauth: Url, netdisk: Url, upload: Url) -> Result<Self, Error> {
        let http = Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(180))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(redact_request_error)?;
        Ok(Self {
            http,
            oauth,
            netdisk,
            upload,
        })
    }
}

fn endpoint(base: &Url, path: &str) -> Result<Url, Error> {
    base.join(path)
        .map_err(|_| Error::InvalidInput("endpoint URL"))
}

fn send(request: RequestBuilder) -> Result<Response, Error> {
    request.send().map_err(redact_request_error)
}

fn redact_request_error(error: reqwest::Error) -> Error {
    // Request URLs may include access tokens or the OAuth client secret.
    if error.is_timeout() {
        Error::Timeout
    } else {
        Error::Transport
    }
}

fn decode<T: DeserializeOwned>(value: Value, operation: &'static str) -> Result<T, Error> {
    serde_json::from_value(value).map_err(|_| Error::Protocol(operation))
}

fn netdisk_response(request: RequestBuilder, operation: &'static str) -> Result<Value, Error> {
    let response = send(request)?;
    let status = response.status();
    let parsed = response.json::<Value>();
    if let Ok(value) = &parsed {
        for field in ["errno", "error_code"] {
            if let Some(code) = value[field].as_i64().filter(|code| *code != 0) {
                if matches!(operation, "precreate" | "superfile2")
                    && ["errmsg", "error_msg", "error_description", "error"]
                        .iter()
                        .filter_map(|field| value[*field].as_str())
                        .any(|message| {
                            let message = message.to_ascii_lowercase();
                            message.contains("uploadid")
                                && ["expired", "invalid", "not found", "过期", "无效", "不存在"]
                                    .iter()
                                    .any(|reason| message.contains(reason))
                        })
                {
                    return Err(Error::UploadSessionExpired);
                }
                return Err(Error::Api { operation, code });
            }
        }
    }
    if !status.is_success() {
        return Err(Error::Http(status.as_u16()));
    }
    parsed.map_err(|error| {
        if error.is_decode() {
            Error::Protocol(operation)
        } else {
            redact_request_error(error)
        }
    })
}
