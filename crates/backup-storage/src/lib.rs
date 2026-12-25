//! Blocking upload drivers. Call from a worker, never the UI thread.
use baidu_netdisk::{BaiduClient, Error as BaiduError, UploadCheckpoint};
use std::{error::Error, fs::File};

pub mod catalog;
pub mod cloud;
pub type StorageError = Box<dyn Error + Send + Sync>;
pub trait UploadDriver {
    fn upload(&self, path: &str, source: File) -> Result<(), StorageError>;
}

pub const BAIDU: &str = "baidu";

// Each connection borrows only its own account's current credential.
// Unknown provider IDs must never fall back to another account or provider.
pub fn connect<'a>(
    provider: &str,
    token: &'a str,
) -> Result<Box<dyn UploadDriver + 'a>, StorageError> {
    match provider {
        BAIDU if !token.is_empty() => Ok(Box::new(Baidu {
            client: BaiduClient::new()?,
            token,
        })),
        BAIDU => Err("missing Baidu credential".into()),
        _ => Err("unsupported storage provider".into()),
    }
}

struct Baidu<'a> {
    client: BaiduClient,
    token: &'a str,
}

impl UploadDriver for Baidu<'_> {
    fn upload(&self, path: &str, mut source: File) -> Result<(), StorageError> {
        let mut checkpoint: Option<UploadCheckpoint> = None;
        for attempt in 0..2 {
            let previous = checkpoint.clone();
            match self.client.upload_resumable(
                self.token,
                path,
                &mut source,
                4 * 1024 * 1024,
                previous.as_ref(),
                |next| {
                    checkpoint = Some(next.clone());
                    Ok(())
                },
            ) {
                Ok(_) => return Ok(()),
                Err(BaiduError::Transport | BaiduError::Timeout | BaiduError::Http(500..=599))
                    if attempt == 0 =>
                {
                    continue;
                }
                Err(error) => return Err(error.into()),
            }
        }
        unreachable!("the final attempt returns its result")
    }
}

#[test]
fn rejects_unknown_provider_and_empty_token() {
    assert!(connect("unknown", "secret").is_err());
    assert!(connect(BAIDU, "").is_err());
}
