use crate::{BaiduClient, Error, decode, endpoint, netdisk_response};
use reqwest::blocking::multipart::{Form, Part};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    io::{Read, Seek, SeekFrom},
};

const FILE_API: &str = "/rest/2.0/xpan/file";
const PART_API: &str = "/rest/2.0/pcs/superfile2";
const MAX_PARALLEL_PARTS: usize = 4;
const MAX_BUFFER_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Deserialize)]
pub struct RemoteFile {
    pub fs_id: u64,
    pub path: String,
    pub size: u64,
}

/// Persist per account and destination. Contains file metadata and a session ID,
/// but no access token. Keep it until the completed file ID is committed locally.
#[derive(Clone, Deserialize, Serialize)]
pub struct UploadCheckpoint {
    path: String,
    size: u64,
    part_size: usize,
    content_md5: String,
    upload_id: String,
    finalizing: bool,
}

#[derive(Deserialize)]
struct ListedFile {
    #[serde(flatten)]
    file: RemoteFile,
    md5: Option<String>,
    isdir: u8,
}

#[derive(Deserialize)]
struct FilePage {
    list: Vec<ListedFile>,
}

#[derive(Deserialize)]
struct Prepared {
    #[serde(default)]
    return_type: u8,
    #[serde(default)]
    uploadid: String,
    block_list: Option<Vec<usize>>,
}

#[derive(Deserialize)]
struct UploadedPart {
    md5: String,
}

impl BaiduClient {
    /// Upload a seekable, stable source. Missing backup directories are created on demand.
    /// The caller selects a part size supported by its Baidu application and account.
    pub fn upload(
        &self,
        access_token: &str,
        path: &str,
        source: &mut (impl Read + Seek),
        part_size: usize,
    ) -> Result<RemoteFile, Error> {
        self.upload_resumable(access_token, path, source, part_size, None, |_| Ok(()))
    }

    /// Save a checkpoint durably before returning success from the callback.
    /// On retry, supply the saved checkpoint and an access token for the same account.
    /// Use a single session per destination. Within it, at most four parts run concurrently.
    pub fn upload_resumable(
        &self,
        access_token: &str,
        path: &str,
        source: &mut (impl Read + Seek),
        part_size: usize,
        checkpoint: Option<&UploadCheckpoint>,
        save: impl FnMut(&UploadCheckpoint) -> std::io::Result<()>,
    ) -> Result<RemoteFile, Error> {
        self.upload_observed(
            access_token,
            path,
            source,
            part_size,
            checkpoint,
            save,
            |_| Ok(()),
        )
    }

    /// Report remotely acknowledged bytes after each batch. Zero-byte calls
    /// are cancellation points during hashing and before the final commit.
    #[allow(clippy::too_many_arguments)]
    pub fn upload_observed(
        &self,
        access_token: &str,
        path: &str,
        source: &mut (impl Read + Seek),
        part_size: usize,
        checkpoint: Option<&UploadCheckpoint>,
        mut save: impl FnMut(&UploadCheckpoint) -> std::io::Result<()>,
        mut progress: impl FnMut(u64) -> std::io::Result<()>,
    ) -> Result<RemoteFile, Error> {
        if access_token.is_empty() {
            return Err(Error::InvalidInput("access token"));
        }
        let segments = path
            .strip_prefix("/apps/")
            .ok_or(Error::InvalidInput("Netdisk path"))?;
        if !segments.contains('/')
            || segments
                .split('/')
                .any(|part| part.is_empty() || part == "." || part == "..")
            || path.contains('\\')
            || path.chars().any(char::is_control)
        {
            return Err(Error::InvalidInput("Netdisk path"));
        }
        if !(1..=MAX_BUFFER_BYTES).contains(&part_size) {
            return Err(Error::InvalidInput("part size"));
        }

        let (directory, _) = path.rsplit_once('/').expect("validated file path");
        let size = source.seek(SeekFrom::End(0))?;
        if size == 0 {
            return Err(Error::InvalidInput("empty file"));
        }
        source.rewind()?;
        let mut buffer = vec![0; (part_size as u64).min(size) as usize];
        let mut checksums = Vec::new();
        let mut remaining = size;
        let mut content_hash = md5::Context::new();
        while remaining > 0 {
            progress(0)?;
            let len = remaining.min(buffer.len() as u64) as usize;
            source.read_exact(&mut buffer[..len])?;
            checksums.push(checksum(&buffer[..len]));
            content_hash.consume(&buffer[..len]);
            remaining -= len as u64;
        }

        drop(buffer);
        let content_md5 = format!("{:x}", content_hash.finalize());
        if let Some(saved) = checkpoint {
            if saved.path != path
                || saved.size != size
                || saved.part_size != part_size
                || saved.content_md5 != content_md5
                || saved.upload_id.is_empty()
            {
                return Err(Error::InvalidInput("checkpoint does not match the file"));
            }
            if saved.finalizing
                && let Some(file) = self.with_backup_directory(access_token, directory, || {
                    self.confirm_pending_create(access_token, path, size, &content_md5)
                })?
            {
                return Ok(file);
            }
        }

        let block_list = serde_json::to_string(&checksums).expect("serializable checksums");
        let size_string = size.to_string();
        let precreate = |upload_id: Option<&str>| {
            let mut fields = vec![
                ("path", path),
                ("size", size_string.as_str()),
                ("isdir", "0"),
                ("autoinit", "1"),
                ("rtype", "0"),
                ("block_list", block_list.as_str()),
            ];
            if let Some(upload_id) = upload_id {
                fields.push(("uploadid", upload_id));
            }
            netdisk_response(
                self.http
                    .post(endpoint(&self.netdisk, FILE_API)?)
                    .query(&[("method", "precreate"), ("access_token", access_token)])
                    .form(&fields),
                "precreate",
            )
        };
        progress(0)?;
        let prepared = self.with_backup_directory(access_token, directory, || {
            match precreate(checkpoint.map(|saved| saved.upload_id.as_str())) {
                Err(Error::UploadSessionExpired) if checkpoint.is_some() => precreate(None),
                result => result,
            }
        })?;
        let response: Prepared = decode(prepared.clone(), "precreate")?;
        if response.return_type == 2 && response.uploadid.is_empty() {
            return confirm_file(decode(prepared, "precreate file metadata")?, path, size);
        }
        let parts = response
            .block_list
            .ok_or(Error::Protocol("precreate block list"))?;
        let unique: HashSet<_> = parts.iter().copied().collect();
        if response.uploadid.is_empty()
            || unique.len() != parts.len()
            || parts.iter().any(|&index| index >= checksums.len())
        {
            return Err(Error::Protocol("precreate part indexes or upload ID"));
        }

        let mut state = UploadCheckpoint {
            path: path.to_owned(),
            size,
            part_size,
            content_md5,
            upload_id: response.uploadid,
            finalizing: false,
        };
        save(&state).map_err(Error::CheckpointIo)?;
        let mut read_part = |index: usize| -> Result<Vec<u8>, Error> {
            let offset = index as u64 * part_size as u64;
            source.seek(SeekFrom::Start(offset))?;
            let len = (size - offset).min(part_size as u64) as usize;
            let mut bytes = vec![0; len];
            source.read_exact(&mut bytes)?;
            let expected = &checksums[index];
            if &checksum(&bytes) != expected {
                return Err(Error::InvalidInput("file changed during upload"));
            }
            Ok(bytes)
        };
        let send_part = |index: usize, bytes: Vec<u8>| -> Result<(), Error> {
            let expected = &checksums[index];
            let uploaded: UploadedPart = decode(
                netdisk_response(
                    self.http
                        .post(endpoint(&self.upload, PART_API)?)
                        .query(&[
                            ("method", "upload"),
                            ("access_token", access_token),
                            ("type", "tmpfile"),
                            ("path", path),
                            ("uploadid", &state.upload_id),
                            ("partseq", &index.to_string()),
                        ])
                        .multipart(Form::new().part("file", Part::bytes(bytes).file_name("part"))),
                    "superfile2",
                )?,
                "superfile2",
            )?;
            if !uploaded.md5.eq_ignore_ascii_case(expected) {
                return Err(Error::Protocol("uploaded part checksum"));
            }
            Ok(())
        };

        // Only the caller seeks the source. Each request owns its bytes, and all
        // requests must finish before a retry can reuse this upload ID.
        let width = MAX_PARALLEL_PARTS.min(MAX_BUFFER_BYTES / part_size);
        for batch in parts.chunks(width) {
            progress(0)?;
            let acknowledged = batch
                .iter()
                .map(|&index| (size - index as u64 * part_size as u64).min(part_size as u64))
                .sum::<u64>();
            if let [index] = batch {
                send_part(*index, read_part(*index)?)?;
                progress(acknowledged)?;
                continue;
            }
            std::thread::scope(|scope| -> Result<(), Error> {
                let mut workers = Vec::with_capacity(batch.len());
                for &index in batch {
                    let bytes = read_part(index)?;
                    let send = &send_part;
                    workers.push(
                        std::thread::Builder::new()
                            .spawn_scoped(scope, move || send(index, bytes))?,
                    );
                }
                for worker in workers {
                    worker
                        .join()
                        .map_err(|_| Error::Protocol("upload worker stopped"))??;
                }
                Ok(())
            })?;
            progress(acknowledged)?;
        }
        progress(0)?;
        state.finalizing = true;
        save(&state).map_err(Error::CheckpointIo)?;
        let created = self.with_backup_directory(access_token, directory, || {
            netdisk_response(
                self.http
                    .post(endpoint(&self.netdisk, FILE_API)?)
                    .query(&[("method", "create"), ("access_token", access_token)])
                    .form(&[
                        ("path", path),
                        ("size", &size_string),
                        ("isdir", "0"),
                        ("rtype", "0"),
                        ("uploadid", &state.upload_id),
                        ("block_list", &block_list),
                    ]),
                "create",
            )
        })?;
        confirm_file(decode(created, "create")?, path, size)
    }

    fn confirm_pending_create(
        &self,
        access_token: &str,
        path: &str,
        size: u64,
        content_md5: &str,
    ) -> Result<Option<RemoteFile>, Error> {
        const PAGE_SIZE: usize = 100;
        let (dir, _) = path.rsplit_once('/').expect("validated absolute file path");
        let mut start = 0;
        loop {
            let page: FilePage = decode(
                netdisk_response(
                    self.http.get(endpoint(&self.netdisk, FILE_API)?).query(&[
                        ("method", "list"),
                        ("access_token", access_token),
                        ("dir", dir),
                        ("start", &start.to_string()),
                        ("limit", &PAGE_SIZE.to_string()),
                    ]),
                    "list",
                )?,
                "list",
            )?;
            let page_len = page.list.len();
            if let Some(entry) = page.list.into_iter().find(|entry| entry.file.path == path) {
                if entry.isdir != 0
                    || !entry
                        .md5
                        .is_some_and(|md5| md5.eq_ignore_ascii_case(content_md5))
                {
                    return Err(Error::Protocol(
                        "could not verify the existing destination file",
                    ));
                }
                return confirm_file(entry.file, path, size).map(Some);
            }
            if page_len < PAGE_SIZE {
                return Ok(None);
            }
            start += page_len;
        }
    }
}

fn checksum(bytes: &[u8]) -> String {
    format!("{:x}", md5::compute(bytes))
}

fn confirm_file(file: RemoteFile, path: &str, size: u64) -> Result<RemoteFile, Error> {
    if file.fs_id == 0 || file.path != path || file.size != size {
        return Err(Error::Protocol("target file metadata"));
    }
    Ok(file)
}
