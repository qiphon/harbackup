pub mod playback;
use crate::{BaiduClient, Error, decode, endpoint, netdisk_response, send};
use serde::Deserialize;
use std::io::Write;
use url::Url;

#[derive(Deserialize)]
struct FileList<T> {
    list: Vec<T>,
}

#[derive(Deserialize)]
struct Entry {
    fs_id: u64,
    path: String,
    size: u64,
    isdir: u8,
}

#[derive(Deserialize)]
struct Metadata {
    fs_id: u64,
    path: String,
    size: u64,
    dlink: String,
    md5: Option<String>,
}

fn permitted(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str().is_some_and(|host| {
            ["baidu.com", "baidupcs.com"].iter().any(|domain| {
                host == *domain
                    || host
                        .strip_suffix(domain)
                        .is_some_and(|prefix| prefix.ends_with('.'))
            })
        })
}

fn thumbnail_url(item: &serde_json::Value, directory: &str, id: u64) -> Option<Url> {
    if item["fs_id"].as_u64()? != id
        || item["isdir"].as_u64()? != 0
        || !within_directory(item["path"].as_str()?, directory)
    {
        return None;
    }
    ["url1", "url2", "url3", "url0"].iter().find_map(|key| {
        let mut url = Url::parse(item["thumbs"][*key].as_str()?).ok()?;
        if url.scheme() == "http" {
            url.set_scheme("https").ok()?;
        }
        permitted(&url).then_some(url)
    })
}

fn within_directory(path: &str, directory: &str) -> bool {
    path.strip_prefix(directory.trim_end_matches('/'))
        .and_then(|suffix| suffix.strip_prefix('/'))
        .is_some_and(|name| !name.is_empty() && !name.contains('/') && !matches!(name, "." | ".."))
}

impl BaiduClient {
    pub fn list_file_backups(
        &self,
        token: &str,
        directory: &str,
        offset: usize,
    ) -> Result<(Vec<crate::RemoteFile>, bool), Error> {
        let (items, more) = self.list_drive(token, directory, offset)?;
        Ok((
            items
                .into_iter()
                .filter(|item| !item.folder)
                .map(|item| crate::RemoteFile {
                    fs_id: item.fs_id,
                    path: item.path,
                    size: item.size,
                })
                .collect(),
            more,
        ))
    }

    pub fn list_drive(
        &self,
        token: &str,
        directory: &str,
        offset: usize,
    ) -> Result<(Vec<DriveItem>, bool), Error> {
        validate_directory(directory)?;
        let result: FileList<Entry> = decode(
            netdisk_response(
                self.http
                    .get(endpoint(&self.netdisk, "/rest/2.0/xpan/file")?)
                    .query(&[
                        ("method", "list"),
                        ("access_token", token),
                        ("dir", directory),
                        ("start", &offset.to_string()),
                        ("limit", "100"),
                        ("order", "time"),
                        ("desc", "1"),
                    ]),
                "list",
            )?,
            "list",
        )?;
        let has_more = result.list.len() == 100;
        let items = result
            .list
            .into_iter()
            .filter(|file| within_directory(&file.path, directory))
            .map(|file| DriveItem {
                name: file.path.rsplit('/').next().unwrap_or_default().to_owned(),
                id: file.fs_id.to_string(),
                fs_id: file.fs_id,
                path: file.path,
                size: file.size,
                folder: file.isdir != 0,
            })
            .collect();
        Ok((items, has_more))
    }

    pub fn delete_drive_file(
        &self,
        token: &str,
        directory: &str,
        id: u64,
        name: &str,
    ) -> Result<(), Error> {
        self.delete_drive_item(token, directory, id, name, false)
    }

    pub fn delete_drive_item(
        &self,
        token: &str,
        directory: &str,
        id: u64,
        name: &str,
        folder: bool,
    ) -> Result<(), Error> {
        validate_directory(directory)?;
        let path = format!("{}/{}", directory.trim_end_matches('/'), name);
        if id == 0
            || !within_directory(&path, directory)
            || name.contains('\\')
            || name.chars().any(char::is_control)
        {
            return Err(Error::InvalidInput("file"));
        }
        // Baidu deletes by path. Recheck the selected ID before issuing the POST.
        let metadata: FileList<Entry> = decode(
            netdisk_response(
                self.http
                    .get(endpoint(&self.netdisk, "/rest/2.0/xpan/multimedia")?)
                    .query(&[
                        ("method", "filemetas"),
                        ("access_token", token),
                        ("fsids", &format!("[{id}]")),
                    ]),
                "filemetas",
            )?,
            "filemetas",
        )?;
        if !matches!(metadata.list.as_slice(), [f] if f.fs_id == id && f.isdir == u8::from(folder) && f.path == path)
        {
            return Err(Error::InvalidInput("file changed"));
        }
        let files = serde_json::json!([path]).to_string();
        let response = netdisk_response(
            self.http
                .post(endpoint(&self.netdisk, "/rest/2.0/xpan/file")?)
                .query(&[
                    ("method", "filemanager"),
                    ("opera", "delete"),
                    ("access_token", token),
                ])
                .form(&[("async", "0"), ("filelist", files.as_str())]),
            "delete",
        )?;
        if response["errno"].as_i64() != Some(0)
            || response["info"].as_array().map(Vec::len) != Some(1)
        {
            return Err(Error::Protocol("delete"));
        }
        match response["info"][0]["errno"].as_i64() {
            Some(0) => Ok(()),
            Some(code) => Err(Error::Api {
                operation: "delete",
                code,
            }),
            None => Err(Error::Protocol("delete")),
        }
    }

    pub fn thumbnail(&self, token: &str, directory: &str, id: u64) -> Result<Vec<u8>, Error> {
        use std::io::Read;
        const LIMIT: u64 = 512 * 1024;
        let timeout = std::time::Duration::from_secs(12);
        validate_directory(directory)?;
        let metadata = netdisk_response(
            self.http
                .get(endpoint(&self.netdisk, "/rest/2.0/xpan/multimedia")?)
                .timeout(timeout)
                .query(&[
                    ("method", "filemetas"),
                    ("access_token", token),
                    ("fsids", &format!("[{id}]")),
                    ("thumb", "1"),
                ]),
            "filemetas",
        )?;
        let mut url = thumbnail_url(&metadata["list"][0], directory, id)
            .ok_or(Error::Protocol("missing thumbnail"))?;
        // Only follow the signed thumbnail URL. Never give the WebView a token or fetch the original.
        for _ in 0..4 {
            let response = send(
                self.http
                    .get(url.clone())
                    .timeout(timeout)
                    .header("User-Agent", "pan.baidu.com")
                    .header("Referer", "https://pan.baidu.com/"),
            )?;
            if response.status().is_redirection() {
                url = response
                    .headers()
                    .get("location")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| url.join(v).ok())
                    .filter(permitted)
                    .ok_or(Error::Protocol("thumbnail redirect"))?;
                continue;
            }
            if !response.status().is_success()
                || response.content_length().is_some_and(|n| n > LIMIT)
            {
                return Err(Error::Protocol("thumbnail response"));
            }
            let mut bytes = Vec::new();
            response.take(LIMIT + 1).read_to_end(&mut bytes)?;
            if bytes.len() as u64 > LIMIT
                || !(bytes.starts_with(b"\xff\xd8\xff")
                    || bytes.starts_with(b"\x89PNG\r\n\x1a\n")
                    || bytes.starts_with(b"GIF8")
                    || (bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP")))
            {
                return Err(Error::Protocol("invalid thumbnail"));
            }
            return Ok(bytes);
        }
        Err(Error::Protocol("too many thumbnail redirects"))
    }

    pub fn drive_source(
        &self,
        token: &str,
        directory: &str,
        id: u64,
    ) -> Result<DriveSource, Error> {
        validate_directory(directory)?;
        let result: FileList<Metadata> = decode(
            netdisk_response(
                self.http
                    .get(endpoint(&self.netdisk, "/rest/2.0/xpan/multimedia")?)
                    .query(&[
                        ("method", "filemetas"),
                        ("access_token", token),
                        ("fsids", &format!("[{id}]")),
                        ("dlink", "1"),
                    ]),
                "filemetas",
            )?,
            "filemetas",
        )?;
        let entry = result
            .list
            .into_iter()
            .find(|entry| entry.fs_id == id && within_directory(&entry.path, directory))
            .ok_or(Error::Protocol("backup file metadata"))?;
        let mut link = Url::parse(&entry.dlink).map_err(|_| Error::Protocol("download URL"))?;
        if !permitted(&link) {
            return Err(Error::Protocol("download URL"));
        }
        link.query_pairs_mut().append_pair("access_token", token);
        Ok(DriveSource { entry, link })
    }

    fn open_source(
        &self,
        source: &DriveSource,
        range: Option<(u64, u64)>,
    ) -> Result<(Url, reqwest::blocking::Response), Error> {
        let mut link = source.link.clone();
        for _ in 0..6 {
            let request = self
                .http
                .get(link.clone())
                .timeout(std::time::Duration::from_secs(3600))
                .header("User-Agent", "pan.baidu.com");
            let response = send(if let Some((start, end)) = range {
                request.header("Range", format!("bytes={start}-{end}"))
            } else {
                request
            })?;
            if response.status().is_redirection() {
                link = response
                    .headers()
                    .get("location")
                    .and_then(|header| header.to_str().ok())
                    .and_then(|location| link.join(location).ok())
                    .filter(permitted)
                    .ok_or(Error::Protocol("download redirect"))?;
                continue;
            }
            if !response.status().is_success() {
                return Err(Error::Http(response.status().as_u16()));
            }
            return Ok((link, response));
        }
        Err(Error::Protocol("too many download redirects"))
    }

    pub fn media_bytes(
        &self,
        source: &DriveSource,
        start: u64,
        end: u64,
    ) -> Result<Vec<u8>, Error> {
        use std::io::Read;
        let size = source.size();
        if start > end || end >= size || end - start >= 32 * 1024 * 1024 {
            return Err(Error::InvalidInput("media range"));
        }
        let partial = start != 0 || end + 1 != size;
        let (_, response) = self.open_source(source, partial.then_some((start, end)))?;
        if partial || response.status().as_u16() == 206 {
            let expected = format!("bytes {start}-{end}/{size}");
            if response.status().as_u16() != 206
                || response
                    .headers()
                    .get("content-range")
                    .and_then(|v| v.to_str().ok())
                    != Some(expected.as_str())
            {
                return Err(Error::Protocol("media range"));
            }
        }
        let mut bytes = Vec::new();
        response.take(end - start + 2).read_to_end(&mut bytes)?;
        if bytes.len() as u64 != end - start + 1 {
            return Err(Error::Protocol("media length"));
        }
        Ok(bytes)
    }

    pub fn download_file_backup(
        &self,
        token: &str,
        directory: &str,
        id: u64,
        output: &mut impl Write,
    ) -> Result<String, Error> {
        let source = self.drive_source(token, directory, id)?;
        let (link, response) = self.open_source(&source, None)?;
        let entry = source.entry;
        let tag = response
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .filter(|v| v.starts_with('"') && v.ends_with('"'));
        let checksum = entry
            .md5
            .as_deref()
            .filter(|v| v.len() == 32 && v.bytes().all(|c| c.is_ascii_hexdigit()));
        if tag.is_some() || checksum.is_some() {
            let mut hash = md5::Context::new();
            if crate::parallel_download(
                || {
                    self.http
                        .get(link.clone())
                        .timeout(std::time::Duration::from_secs(3600))
                        .header("User-Agent", "pan.baidu.com")
                },
                entry.size,
                tag,
                output,
                |bytes| hash.consume(bytes),
            )? {
                if let Some(sum) = checksum
                    && !sum.eq_ignore_ascii_case(&format!("{:x}", hash.finalize()))
                {
                    return Err(Error::Protocol("download checksum"));
                }
                return Ok(entry.path);
            }
        }
        let size = std::io::copy(
            &mut std::io::Read::take(response, entry.size.saturating_add(1)),
            output,
        )?;
        if size != entry.size {
            return Err(Error::Protocol("download file size"));
        }
        Ok(entry.path)
    }
}

fn validate_directory(directory: &str) -> Result<(), Error> {
    if directory != "/"
        && (!directory.starts_with('/')
            || directory[1..]
                .split('/')
                .any(|part| matches!(part, "" | "." | "..") || part.chars().any(char::is_control)))
    {
        return Err(Error::InvalidInput("directory"));
    }
    Ok(())
}

#[derive(serde::Serialize)]
pub struct DriveItem {
    pub id: String,
    pub name: String,
    pub folder: bool,
    pub size: u64,
    #[serde(skip)]
    fs_id: u64,
    #[serde(skip)]
    path: String,
}

// The authenticated URL must never be serialized or logged.
pub struct DriveSource {
    entry: Metadata,
    link: Url,
}
impl DriveSource {
    pub fn size(&self) -> u64 {
        self.entry.size
    }
    pub fn path(&self) -> &str {
        &self.entry.path
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thumbnail_is_scoped_to_the_requested_file_and_baidu() {
        let item = serde_json::json!({"fs_id":9,"path":"/相册/a.jpg","isdir":0,"thumbs":{
            "url1":"https://baidu.com.invalid/image",
            "url2":"http://thumbnail0.baidupcs.com/thumbnail/file?size=small"
        }});
        assert_eq!(
            thumbnail_url(&item, "/相册", 9).unwrap().as_str(),
            "https://thumbnail0.baidupcs.com/thumbnail/file?size=small"
        );
        assert!(thumbnail_url(&item, "/相册", 10).is_none());
        assert!(thumbnail_url(&item, "/", 9).is_none());
        let mut bad = item.clone();
        bad["isdir"] = 1.into();
        assert!(thumbnail_url(&bad, "/相册", 9).is_none());
        bad["isdir"] = 0.into();
        bad["thumbs"]["url2"] = "https://untrusted.invalid/a".into();
        assert!(thumbnail_url(&bad, "/相册", 9).is_none());
    }

    #[test]
    fn missing_thumbnail_does_not_download_the_original() {
        let mut server = mockito::Server::new();
        let mut client = BaiduClient::new().unwrap();
        client.netdisk = Url::parse(&server.url()).unwrap();
        let meta = server.mock("GET","/rest/2.0/xpan/multimedia")
            .match_query(mockito::Matcher::AllOf(vec![
                mockito::Matcher::UrlEncoded("method".into(),"filemetas".into()),
                mockito::Matcher::UrlEncoded("thumb".into(),"1".into()),
                mockito::Matcher::UrlEncoded("fsids".into(),"[9]".into()),
            ]))
            .with_body(r#"{"errno":0,"list":[{"fs_id":9,"path":"/a.jpg","isdir":0,"dlink":"https://d.pcs.baidu.com/file"}]}"#)
            .create();
        assert!(matches!(
            client.thumbnail("token", "/", 9),
            Err(Error::Protocol("missing thumbnail"))
        ));
        meta.assert();
    }

    #[test]
    fn delete_checks_identity_and_item_result() {
        let mut server = mockito::Server::new();
        let mut client = BaiduClient::new().unwrap();
        client.netdisk = Url::parse(&server.url()).unwrap();
        let meta = server
            .mock("GET", "/rest/2.0/xpan/multimedia")
            .match_query(mockito::Matcher::Any)
            .with_body(r#"{"errno":0,"list":[{"fs_id":42,"path":"/a b","size":8,"isdir":0}]}"#)
            .expect(4)
            .create();
        assert!(client.delete_drive_file("token", "/", 43, "a b").is_err());
        assert!(client.delete_drive_file("token", "/", 42, "other").is_err());
        assert!(
            client
                .delete_drive_file("token", "/", 42, "../a b")
                .is_err()
        );
        for code in [0, -9] {
            let post = server
                .mock("POST", "/rest/2.0/xpan/file")
                .match_query(mockito::Matcher::UrlEncoded(
                    "opera".into(),
                    "delete".into(),
                ))
                .match_body(mockito::Matcher::UrlEncoded(
                    "filelist".into(),
                    r#"["/a b"]"#.into(),
                ))
                .with_body(serde_json::json!({"errno":0,"info":[{"errno":code}]}).to_string())
                .create();
            assert_eq!(
                client.delete_drive_file("token", "/", 42, "a b").is_ok(),
                code == 0
            );
            post.assert();
            post.remove();
        }
        meta.assert();
        meta.remove();
        let folder = server
            .mock("GET", "/rest/2.0/xpan/multimedia")
            .match_query(mockito::Matcher::Any)
            .with_body(r#"{"errno":0,"list":[{"fs_id":42,"path":"/a b","size":0,"isdir":1}]}"#)
            .create();
        assert!(matches!(
            client.delete_drive_file("token", "/", 42, "a b"),
            Err(Error::InvalidInput(_))
        ));
        folder.assert();
    }

    #[test]
    fn delete_folder_requires_exact_child_and_type() {
        let mut server = mockito::Server::new();
        let mut client = BaiduClient::new().unwrap();
        client.netdisk = Url::parse(&server.url()).unwrap();
        let remove = |name| client.delete_drive_item("token", "/相册", 42, name, true);
        for invalid in ["", ".", "..", "子/目录", "/"] {
            assert!(matches!(remove(invalid), Err(Error::InvalidInput(_))));
        }
        for isdir in [0, 1] {
            let meta = server.mock("GET", "/rest/2.0/xpan/multimedia")
                .match_query(mockito::Matcher::Any)
                .with_body(serde_json::json!({"errno":0,"list":[{"fs_id":42,"path":"/相册/旅行 & 家人","size":0,"isdir":isdir}]}).to_string())
                .create();
            let post = server
                .mock("POST", "/rest/2.0/xpan/file")
                .match_query(mockito::Matcher::UrlEncoded(
                    "opera".into(),
                    "delete".into(),
                ))
                .match_body(mockito::Matcher::UrlEncoded(
                    "filelist".into(),
                    r#"["/相册/旅行 & 家人"]"#.into(),
                ))
                .with_body(r#"{"errno":0,"info":[{"errno":0}]}"#)
                .expect(isdir)
                .create();
            assert_eq!(remove("旅行 & 家人").is_ok(), isdir == 1);
            meta.assert();
            post.assert();
            meta.remove();
            post.remove();
        }
    }

    #[test]
    fn playback_requires_the_requested_bytes_and_bounds() {
        let mut server = mockito::Server::new();
        let source = DriveSource {
            entry: Metadata {
                fs_id: 1,
                path: "/a.mp4".into(),
                size: 8,
                dlink: String::new(),
                md5: None,
            },
            link: Url::parse(&format!("{}/video", server.url())).unwrap(),
        };
        let client = BaiduClient::new().unwrap();
        for (status, range, data, valid) in [
            (206, "bytes 2-4/8", "abc", true),
            (206, "bytes 0-2/8", "abc", false),
            (206, "bytes 2-4/8", "ab", false),
            (200, "bytes 2-4/8", "abc", false),
        ] {
            let stream = server
                .mock("GET", "/video")
                .match_header("range", "bytes=2-4")
                .match_header("user-agent", "pan.baidu.com")
                .with_status(status)
                .with_header("content-range", range)
                .with_body(data)
                .create();
            let result = client.media_bytes(&source, 2, 4);
            assert_eq!(result.is_ok(), valid);
            if valid {
                assert_eq!(result.unwrap(), b"abc");
            }
            stream.assert();
            server.reset();
        }
        assert!(client.media_bytes(&source, 5, 8).is_err());
    }

    #[test]
    fn restricts_download_links_and_redirects_to_baidu() {
        for url in [
            "https://d.pcs.baidu.com/file",
            "https://cdn.baidupcs.com/file",
        ] {
            assert!(permitted(&Url::parse(url).unwrap()));
        }
        for url in [
            "http://d.pcs.baidu.com/file",
            "https://pcs.baidu.com.example.org/file",
            "https://foo:bar@d.pcs.baidu.com/file",
            "https://d.pcs.baidu.com:1234/file",
        ] {
            assert!(!permitted(&Url::parse(url).unwrap()));
        }
    }
}
