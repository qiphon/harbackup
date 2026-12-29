use baidu_netdisk::{BaiduClient, Error, UploadCheckpoint};
use std::{fs::File, io, path::Path};

// The checkpoint contains an upload ID and content fingerprint, never a token.
// The caller assigns a new destination for every different source/version.
pub fn upload(
    token: &str,
    remote: &str,
    local: &Path,
    checkpoint: Option<&Path>,
    mut progress: impl FnMut(u64) -> io::Result<()>,
) -> Result<(), backup_storage::StorageError> {
    let mut source = File::open(local)?;
    let client = BaiduClient::new()?;
    let mut saved: Option<UploadCheckpoint> = checkpoint
        .and_then(|file| std::fs::read(file).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok());
    for attempt in 0..2 {
        let previous = saved.clone();
        let result = client.upload_observed(
            token,
            remote,
            &mut source,
            4 * 1024 * 1024,
            previous.as_ref(),
            |next| {
                if let Some(file) = checkpoint {
                    let mut temp = tempfile::NamedTempFile::new_in(
                        file.parent()
                            .ok_or_else(|| io::Error::other("checkpoint"))?,
                    )?;
                    serde_json::to_writer(&mut temp, next)?;
                    temp.as_file().sync_all()?;
                    temp.persist(file)?;
                }
                saved = Some(next.clone());
                Ok(())
            },
            &mut progress,
        );
        match result {
            Ok(_) => return Ok(()),
            Err(Error::Transport | Error::Timeout | Error::Http(500..=599)) if attempt == 0 => {
                continue;
            }
            Err(Error::InvalidInput(_)) if attempt == 0 && previous.is_some() => {
                // A document provider can change the content without changing its timestamp.
                saved = None;
            }
            Err(e) => return Err(e.into()),
        }
    }
    unreachable!()
}
