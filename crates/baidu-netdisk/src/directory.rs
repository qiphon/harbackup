//! Backup destinations are relative to the Netdisk application's /apps namespace.
use crate::{BaiduClient, Error, endpoint, netdisk_response};

const FILE_API: &str = "/rest/2.0/xpan/file";

pub fn backup_directory(folder: &str) -> Result<String, Error> {
    let folder = folder.trim();
    if folder.split('/').any(|part| {
        matches!(part, "" | "." | "..")
            || part.trim() != part
            || part
                .chars()
                .any(|c| c.is_control() || r#"\:*?"<>|"#.contains(c))
    }) {
        return Err(Error::InvalidInput("backup directory"));
    }
    Ok(format!("/apps/{folder}"))
}

fn missing(error: &Error) -> bool {
    matches!(
        error,
        Error::Api {
            code: -9 | 31066,
            ..
        }
    )
}

impl BaiduClient {
    /// Configuration backups have no deduplication scan. Provision the selected
    /// folder up front even when the provider rejects precreate with a generic error.
    pub fn ensure_backup_directory(&self, token: &str, folder: &str) -> Result<(), Error> {
        let directory = backup_directory(folder)?;
        if token.is_empty() {
            return Err(Error::InvalidInput("access token"));
        }
        if !self.directory_exists(token, &directory)? {
            self.create_missing_directories(token, &directory)?;
        }
        Ok(())
    }

    // Never list /apps itself, which isn't accessible with directory-scoped access.
    fn directory_exists(&self, token: &str, directory: &str) -> Result<bool, Error> {
        let response = netdisk_response(
            self.http.get(endpoint(&self.netdisk, FILE_API)?).query(&[
                ("method", "list"),
                ("access_token", token),
                ("dir", directory),
                ("start", "0"),
                ("limit", "1"),
            ]),
            "list",
        );
        match response {
            Ok(value) if value["list"].is_array() => Ok(true),
            Ok(_) => Err(Error::Protocol("directory listing")),
            Err(e) if missing(&e) => Ok(false),
            Err(e) => Err(e),
        }
    }

    fn create_missing_directories(&self, token: &str, directory: &str) -> Result<(), Error> {
        let relative = directory
            .strip_prefix("/apps/")
            .ok_or(Error::InvalidInput("backup directory"))?;
        if backup_directory(relative)? != directory || token.is_empty() {
            return Err(Error::InvalidInput("backup directory"));
        }
        let mut missing = vec![directory];
        let mut current = directory;
        while let Some((parent, _)) = current.rsplit_once('/') {
            if parent == "/apps" || self.directory_exists(token, parent)? {
                break;
            }
            missing.push(parent);
            current = parent;
        }
        for path in missing.into_iter().rev() {
            let result = netdisk_response(
                self.http
                    .post(endpoint(&self.netdisk, FILE_API)?)
                    .query(&[("method", "create"), ("access_token", token)])
                    .form(&[
                        ("path", path),
                        ("size", "0"),
                        ("isdir", "1"),
                        ("rtype", "0"),
                        ("block_list", "[]"),
                    ]),
                "mkdir",
            );
            match result {
                Ok(value) if value["path"] == path && value["isdir"] == 1 => {}
                Ok(_) => return Err(Error::Protocol("created directory")),
                // A concurrent upload may have created it since the lookup.
                Err(Error::Api {
                    code: -8 | 31061, ..
                }) if self.directory_exists(token, path)? => {}
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    // The first page doubles as the existence check for manual and scheduled
    // batches. Re-read it after creation so concurrent uploads count for dedup.
    pub fn list_for_upload(
        &self,
        token: &str,
        directory: &str,
        offset: usize,
    ) -> Result<(Vec<crate::RemoteFile>, bool), Error> {
        let list = || self.list_file_backups(token, directory, offset);
        if offset == 0 {
            self.with_backup_directory(token, directory, list)
        } else {
            list()
        }
    }

    // Retry only a missing parent, once. Don't add a network round trip to
    // every photo in a batch, or retry unrelated permission and quota errors.
    pub(crate) fn with_backup_directory<T>(
        &self,
        token: &str,
        directory: &str,
        operation: impl Fn() -> Result<T, Error>,
    ) -> Result<T, Error> {
        match operation() {
            Err(e) if missing(&e) => {
                self.create_missing_directories(token, directory)?;
                operation()
            }
            result => result,
        }
    }
}
