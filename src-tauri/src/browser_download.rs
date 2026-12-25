use reqwest::{
    Client, Response,
    header::{
        ACCEPT_ENCODING, CONTENT_DISPOSITION, CONTENT_RANGE, COOKIE, ETAG, IF_RANGE, RANGE,
        USER_AGENT,
    },
};
use std::{
    fs::File,
    io::{self, Read, Seek, Write},
    path::Path,
    time::Duration,
};
use url::Url;

type Report<'a> = dyn Fn(u64, Option<u64>) + Sync + 'a;

fn copy_counted(
    mut input: impl Read,
    output: &mut impl Write,
    length: Option<u64>,
    report: &Report<'_>,
    signal: &tokio::sync::watch::Receiver<bool>,
) -> io::Result<u64> {
    let mut buffer = vec![0; 64 * 1024];
    let mut written = 0;
    loop {
        if *signal.borrow() {
            return Err(io::Error::other("下载已中断"));
        }
        let bytes = match input.read(&mut buffer) {
            Ok(0) => return Ok(written),
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        output.write_all(&buffer[..bytes])?;
        written += bytes as u64;
        report(bytes as u64, length);
    }
}

#[test]
fn progress_counts_written_bytes_across_parts() {
    use std::sync::atomic::{AtomicU64, Ordering};
    let sum = AtomicU64::new(0);
    for part in [65537, 100] {
        copy_counted(
            &vec![0; part][..],
            &mut io::sink(),
            Some(65637),
            &|n, total| {
                assert_eq!(total, Some(65637));
                sum.fetch_add(n, Ordering::Relaxed);
            },
            &tokio::sync::watch::channel(false).1,
        )
        .unwrap();
    }
    assert_eq!(sum.load(Ordering::Relaxed), 65637);
}

const WORKERS: u64 = 4;
const RANGE_THRESHOLD: u64 = 2;

pub(crate) fn action_archive(url: &Url) -> bool {
    if url.scheme() != "https" || url.port().is_some() || !allowed_url(url) {
        return false;
    }
    let numeric = |v: &str| !v.is_empty() && v.bytes().all(|c| c.is_ascii_digit());
    let parts = url
        .path_segments()
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
    match (url.host_str(), parts.as_slice()) {
        (Some("github.com"), [_, _, "actions", "runs", run, "artifacts", id]) => {
            numeric(run) && numeric(id)
        }
        (Some("nightly.link"), [_, _, "actions", "artifacts", zip]) => {
            zip.strip_suffix(".zip").is_some_and(numeric)
        }
        _ => false,
    }
}

pub(crate) fn archive_name(url: &Url) -> Option<String> {
    if !action_archive(url) {
        return None;
    }
    let (_, name) = url
        .fragment()?
        .strip_prefix("ab-sha256=")?
        .split_once("&name=")?;
    let decoded = percent_encoding::percent_decode_str(name)
        .decode_utf8()
        .ok()?;
    decoded.ends_with(".zip").then(|| filename(&decoded))
}

fn verify_archive(
    file: &mut File,
    digest: Option<&str>,
    signal: &tokio::sync::watch::Receiver<bool>,
) -> Result<(), &'static str> {
    use sha2::{Digest, Sha256};
    let error = "无法读取 Actions 产物。";
    file.rewind().map_err(|_| error)?;
    let mut buffer = [0; 65536];
    let mut hash = Sha256::new();
    let mut first = true;
    loop {
        if *signal.borrow() {
            return Err("下载已中断。");
        }
        let n = file.read(&mut buffer).map_err(|_| error)?;
        if first
            && !buffer[..n].starts_with(b"PK\x03\x04")
            && !buffer[..n].starts_with(b"PK\x05\x06")
        {
            return Err("未收到 Actions ZIP 文件，请检查登录状态或产物是否已过期。");
        }
        first = false;
        if n == 0 || digest.is_none() {
            break;
        }
        hash.update(&buffer[..n]);
    }
    if let Some(expected) = digest
        && !format!("{:x}", hash.finalize()).eq_ignore_ascii_case(expected)
    {
        return Err("Actions 产物 SHA-256 校验失败，请重新下载。");
    }
    file.rewind().map_err(|_| error)
}

fn github_asset(url: &Url) -> bool {
    url.scheme() == "https"
        && matches!(
            url.host_str(),
            Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com")
        )
}

fn release_link(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some("github.com")
        && matches!(
            url.path_segments()
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .as_slice(),
            [_, _, "releases", "download", _, _] | [_, _, "releases", "latest", "download", _]
        )
}

pub(crate) fn allowed_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some_and(|host| {
            let host = host.trim_end_matches('.');
            !matches!(
                host,
                "tauri.localhost" | "ipc.localhost" | "asset.localhost"
            ) && !(matches!(host, "localhost" | "127.0.0.1" | "[::1]") && url.port() == Some(1420))
        })
        && url.username().is_empty()
        && url.password().is_none()
}

pub(crate) fn filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|ch| {
            if ch.is_control() || "/\\:*?\"<>|".contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let cleaned = cleaned.trim_matches([' ', '.']);
    let device = cleaned
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    let reserved = matches!(device.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (device.len() == 4
            && (device.starts_with("COM") || device.starts_with("LPT"))
            && device.as_bytes()[3].is_ascii_digit());
    let mut result = if reserved {
        "_".to_owned()
    } else {
        String::new()
    };
    for ch in cleaned.chars() {
        if result.len() + ch.len_utf8() > 180 {
            break;
        }
        result.push(ch);
    }
    if result.is_empty() {
        "download".into()
    } else {
        result
    }
}

fn ranges(length: u64) -> Vec<(u64, u64)> {
    let part_size = length.div_ceil(WORKERS).max(1);
    (0..length)
        .step_by(part_size.try_into().unwrap_or(usize::MAX))
        .map(|start| (start, start.saturating_add(part_size - 1).min(length - 1)))
        .collect()
}

fn strong_etag(response: &Response) -> Option<String> {
    response
        .headers()
        .get(ETAG)?
        .to_str()
        .ok()
        .filter(|value| value.starts_with('"') && value.ends_with('"'))
        .map(str::to_owned)
}

struct Transfer {
    client: Client,
    url: Url,
    cookie: Option<String>,
    user_agent: Option<String>,
    runtime: tokio::runtime::Handle,
    signal: tokio::sync::watch::Receiver<bool>,
}

impl Transfer {
    // Workers run on blocking threads. Dropping the losing HTTP future also
    // interrupts stalled requests, without waiting for another data chunk.
    fn wait<T>(&self, operation: impl std::future::Future<Output = T>) -> Option<T> {
        let mut signal = self.signal.clone();
        self.runtime.block_on(async {
            tokio::select! {
                biased;
                _ = signal.wait_for(|cancelled| *cancelled) => None,
                result = operation => Some(result),
            }
        })
    }

    fn copy_response(
        &self,
        mut response: Response,
        output: &mut File,
        total: Option<u64>,
        limit: Option<u64>,
        report: &Report<'_>,
    ) -> io::Result<Option<u64>> {
        self.wait(async {
            let mut written = 0u64;
            loop {
                let chunk = match response.chunk().await {
                    Ok(Some(chunk)) => chunk,
                    Ok(None) => return Ok(Some(written)),
                    Err(_) => return Ok(None),
                };
                written = written.saturating_add(chunk.len() as u64);
                if *self.signal.borrow() || limit.is_some_and(|max| written > max) {
                    return Ok(None);
                }
                output.write_all(&chunk)?;
                report(chunk.len() as u64, total);
            }
        })
        .unwrap_or(Ok(None))
    }

    fn get(&self, target: &Url) -> reqwest::RequestBuilder {
        let mut request = self
            .client
            .get(target.clone())
            .header(ACCEPT_ENCODING, "identity");
        // A resolved asset URL is a signed CDN request, not a GitHub session.
        if target == &self.url
            && let Some(cookie) = &self.cookie
        {
            request = request.header(COOKIE, cookie);
        }
        if release_link(target) || action_archive(target) {
            request = request.header(reqwest::header::CACHE_CONTROL, "no-cache");
        }
        if let Some(user_agent) = &self.user_agent {
            request = request.header(USER_AGENT, user_agent);
        }
        request
    }

    fn parallel(
        &self,
        source: &Url,
        length: u64,
        etag: &str,
        target: &mut File,
        directory: &Path,
        report: &Report<'_>,
    ) -> Option<()> {
        let parts = std::thread::scope(|scope| {
            let workers: Vec<_> = ranges(length)
                .into_iter()
                .map(|(start, end)| {
                    scope.spawn(move || {
                        let request = self
                            .get(source)
                            .header(RANGE, format!("bytes={start}-{end}"))
                            .header(IF_RANGE, etag);
                        // send() creates Tokio timers immediately. These scoped OS
                        // threads only have a reactor inside wait's block_on.
                        let response = self.wait(async { request.send().await })?.ok()?;
                        let expected = format!("bytes {start}-{end}/{length}");
                        if response.status() != reqwest::StatusCode::PARTIAL_CONTENT
                            || response.headers().get(CONTENT_RANGE)?.to_str().ok()? != expected
                            || strong_etag(&response).as_deref() != Some(etag)
                        {
                            return None;
                        }
                        let part_size = end - start + 1;
                        let mut part = tempfile::tempfile_in(directory).ok()?;
                        let size = self
                            .copy_response(
                                response,
                                &mut part,
                                Some(length),
                                Some(part_size),
                                report,
                            )
                            .ok()??;
                        if size != part_size {
                            return None;
                        }
                        part.rewind().ok()?;
                        Some(part)
                    })
                })
                .collect();
            let joined = workers
                .into_iter()
                .map(|worker| worker.join().ok().flatten())
                .collect::<Vec<_>>();
            joined.into_iter().collect::<Option<Vec<_>>>()
        })?;
        for mut part in parts {
            copy_counted(&mut part, target, None, &|_, _| {}, &self.signal).ok()?;
        }
        Some(())
    }
}

fn fresh_client() -> Result<Client, &'static str> {
    Client::builder()
        .referer(false)
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(3600))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 10
                || !allowed_url(attempt.url())
                || (attempt
                    .previous()
                    .last()
                    .is_some_and(|url| url.scheme() == "https")
                    && attempt.url().scheme() != "https")
            {
                attempt.error("unsupported redirect")
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|_| "无法启动下载。")
}

pub(crate) fn download(
    url: Url,
    suggested: Option<String>,
    cookie: Option<String>,
    user_agent: Option<String>,
    directory: &Path,
    report: &Report<'_>,
    signal: tokio::sync::watch::Receiver<bool>,
) -> Result<(tempfile::NamedTempFile, String), &'static str> {
    if !allowed_url(&url) {
        return Err("仅支持有效的 HTTP 或 HTTPS 下载链接。");
    }
    let archive = action_archive(&url);
    let mut url = url;
    let digest = if archive {
        let hash = url
            .fragment()
            .and_then(|v| v.strip_prefix("ab-sha256="))
            .map(|value| value.split('&').next().unwrap_or_default().to_owned());
        url.set_fragment(None);
        hash
    } else {
        None
    };
    let client = fresh_client()?;
    let mut transfer = Transfer {
        client,
        url,
        cookie,
        user_agent,
        runtime: tokio::runtime::Handle::current(),
        signal,
    };
    // Retry from the durable link, never from a previous attempt's signed redirect.
    // A new connection and a single stream also work on networks that reject ranges.
    for attempt in 0..3 {
        if attempt != 0 {
            report(0, None);
            transfer
                .wait(async { tokio::time::sleep(Duration::from_millis(350 * attempt)).await })
                .ok_or("下载已中断。")?;
            transfer.client = fresh_client()?;
        }
        let response = match transfer
            .wait(async { transfer.get(&transfer.url).send().await })
            .ok_or("下载已中断。")?
        {
            Ok(r) => r,
            Err(e) if e.is_redirect() => return Err("下载链接跳转异常。"),
            Err(e) if attempt < 2 && (e.is_timeout() || e.is_connect() || e.is_request()) => {
                continue;
            }
            Err(e) if e.is_timeout() => return Err("连接下载服务器超时，请检查网络。"),
            Err(_) => return Err("无法连接下载服务器，请检查网络或 VPN 分流。"),
        };
        let status = response.status().as_u16();
        if attempt < 2
            && (matches!(status, 408 | 500 | 502 | 503 | 504)
                || (matches!(status, 403 | 618)
                    && ((release_link(&transfer.url) && github_asset(response.url()))
                        || (archive && response.url().host_str() != transfer.url.host_str()))))
        {
            continue;
        }
        match status {
            401 | 403 | 618 => return Err("下载权限不足或链接已过期，请返回原页面重新下载。"),
            404 => return Err("找不到下载文件，请确认文件仍存在且有访问权限。"),
            429 => return Err("服务器限制了下载频率，请稍后重试。"),
            _ => {}
        }
        match save_response(
            &transfer,
            response,
            suggested.clone(),
            directory,
            report,
            attempt == 0,
        )? {
            Some((mut file, name)) => {
                if archive {
                    verify_archive(file.as_file_mut(), digest.as_deref(), &transfer.signal)?;
                }
                return Ok((file, name));
            }
            None if *transfer.signal.borrow() => return Err("下载已中断。"),
            None => continue,
        }
    }
    Err("文件传输中断或不完整，请检查网络后重试。")
}

fn save_response(
    transfer: &Transfer,
    response: Response,
    suggested: Option<String>,
    directory: &Path,
    report: &Report<'_>,
    allow_parallel: bool,
) -> Result<Option<(tempfile::NamedTempFile, String)>, &'static str> {
    if response.status() != reqwest::StatusCode::OK {
        return Err("服务器没有返回完整文件。");
    }
    let name = suggested
        .filter(|name| !name.is_empty())
        .or_else(|| {
            response
                .headers()
                .get(CONTENT_DISPOSITION)?
                .to_str()
                .ok()?
                .split(';')
                .skip(1)
                .find_map(|item| {
                    let (key, value) = item.trim().split_once('=')?;
                    key.eq_ignore_ascii_case("filename")
                        .then(|| value.trim_matches('"').to_owned())
                })
        })
        .or_else(|| {
            response
                .url()
                .path_segments()?
                .next_back()
                .filter(|part| !part.is_empty())
                .map(|part| {
                    percent_encoding::percent_decode_str(part)
                        .decode_utf8_lossy()
                        .into_owned()
                })
        })
        .unwrap_or_default();
    if (name.to_ascii_lowercase().ends_with(".apk")
        || release_link(&transfer.url)
        || github_asset(&transfer.url))
        && response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("text/html"))
    {
        return Err("下载链接返回了网页，请确认登录状态或重新获取文件链接。");
    }
    let mut file =
        tempfile::NamedTempFile::new_in(directory).map_err(|_| "无法创建下载临时文件。")?;
    let length = response.content_length();
    report(0, length);
    let response = if allow_parallel
        && let (Some(length), Some(etag)) = (
            length.filter(|length| *length >= RANGE_THRESHOLD),
            strong_etag(&response),
        ) {
        let asset = github_asset(response.url()) || action_archive(&transfer.url);
        let source = if asset {
            response.url().clone()
        } else {
            transfer.url.clone()
        };
        // Don't keep a fifth idle CDN stream open while the workers are busy.
        let original = if asset {
            drop(response);
            None
        } else {
            Some(response)
        };
        if transfer
            .parallel(
                &source,
                length,
                &etag,
                file.as_file_mut(),
                directory,
                report,
            )
            .is_some()
        {
            return Ok(Some((file, filename(&name))));
        }
        report(0, Some(length)); // Discard partial ranges before restarting.
        file.as_file_mut()
            .set_len(0)
            .and_then(|_| file.rewind())
            .map_err(|_| "无法重置下载文件。")?;
        let Some(response) = original else {
            return Ok(None);
        };
        response
    } else {
        response
    };
    let actual = transfer
        .copy_response(response, file.as_file_mut(), length, length, report)
        .map_err(|_| "无法写入下载文件，请检查剩余存储空间。")?;
    if actual.is_none() || (length.is_some() && length != actual) {
        return Ok(None);
    }
    file.flush().map_err(|_| "无法保存下载文件。")?;
    Ok(Some((file, filename(&name))))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn actions_archive_identity_and_validation() {
        use sha2::{Digest, Sha256};
        let bytes = b"PK\x03\x04example";
        let hash = format!("{:x}", Sha256::digest(bytes));
        for base in [
            "https://github.com/o/r/actions/runs/10/artifacts/22",
            "https://nightly.link/o/r/actions/artifacts/22.zip",
        ] {
            let url =
                Url::parse(&format!("{base}#ab-sha256={hash}&name=Android%20debug.zip")).unwrap();
            assert_eq!(archive_name(&url).as_deref(), Some("Android debug.zip"));
        }
        for base in [
            "https://github.com.invalid/o/r/actions/runs/10/artifacts/22",
            "https://github.com/o/r/actions/runs/10",
            "https://nightly.link/o/r/actions/artifacts/no.zip",
        ] {
            assert!(!action_archive(&Url::parse(base).unwrap()));
        }
        let (stop, signal) = tokio::sync::watch::channel(false);
        let mut file = tempfile::tempfile().unwrap();
        file.write_all(bytes).unwrap();
        verify_archive(&mut file, Some(&hash), &signal).unwrap();
        assert!(verify_archive(&mut file, Some(&"a".repeat(64)), &signal).is_err());
        file.rewind().unwrap();
        file.write_all(b"<html>login").unwrap();
        assert!(verify_archive(&mut file, None, &signal).is_err());
        stop.send(true).unwrap();
        assert_eq!(
            verify_archive(&mut file, None, &signal),
            Err("下载已中断。")
        );
    }

    #[test]
    fn release_workers_use_signed_url_without_forwarding_login() {
        let url = Url::parse("https://github.com/org/repo/releases/download/v1/test.apk").unwrap();
        let cdn =
            Url::parse("https://release-assets.githubusercontent.com/file?sig=a%2Bb").unwrap();
        assert!(release_link(&url));
        assert!(github_asset(&cdn));
        assert!(release_link(
            &Url::parse("https://github.com/org/repo/releases/latest/download/app").unwrap()
        ));
        assert!(!release_link(
            &Url::parse("https://github.com/org/repo/releases/tag/v1").unwrap()
        ));
        assert!(!github_asset(
            &Url::parse("https://release-assets.githubusercontent.com.example.org/file").unwrap()
        ));
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let transfer = Transfer {
            client: fresh_client().unwrap(),
            url,
            cookie: Some("session=test".into()),
            user_agent: None,
            runtime: runtime.handle().clone(),
            signal: tokio::sync::watch::channel(false).1,
        };
        let original = transfer.get(&transfer.url).build().unwrap();
        assert!(original.headers().contains_key(COOKIE));
        assert_eq!(
            original.headers()[reqwest::header::CACHE_CONTROL],
            "no-cache"
        );
        let worker = transfer.get(&cdn).build().unwrap();
        assert_eq!(worker.url(), &cdn);
        assert!(!worker.headers().contains_key(COOKIE));
    }

    #[test]
    fn interrupted_body_refreshes_redirect_and_discards_partial_bytes() {
        use std::io::{BufRead, BufReader};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!(
            "http://{}/asset.apk",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let server = std::thread::spawn(move || {
            for (path, status, reply) in [
                (
                    "/asset.apk",
                    "302 Found",
                    "Location: /first\r\nContent-Length: 0\r\n\r\n",
                ),
                ("/first", "200 OK", "Content-Length: 8\r\n\r\nold"),
                (
                    "/asset.apk",
                    "302 Found",
                    "Location: /fresh\r\nContent-Length: 0\r\n\r\n",
                ),
                ("/fresh", "200 OK", "Content-Length: 8\r\n\r\ncomplete"),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut lines = BufReader::new(&stream).lines().map(Result::unwrap);
                let request = lines.next().unwrap();
                assert!(request.starts_with(&format!("GET {path} ")), "{request}");
                for header in lines.take_while(|line| !line.is_empty()) {
                    assert!(!header.to_ascii_lowercase().starts_with("range:"));
                }
                // 每条连接只处理一次请求，明确告知客户端不要在重定向时复用它。
                write!(stream, "HTTP/1.1 {status}\r\nConnection: close\r\n{reply}").unwrap();
            }
        });
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let _guard = runtime.enter();
        let (_sender, signal) = tokio::sync::watch::channel(false);
        let dir = tempfile::tempdir().unwrap();
        let (file, _) = download(
            url,
            Some("app.apk".into()),
            None,
            None,
            dir.path(),
            &|_, _| {},
            signal,
        )
        .unwrap();
        assert_eq!(std::fs::read(file.path()).unwrap(), b"complete");
        server.join().unwrap();
    }

    #[test]
    fn scoped_workers_send_ranges_inside_runtime_and_merge_in_order() {
        use std::io::{BufRead, BufReader};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!(
            "http://{}/asset.apk",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let server = std::thread::spawn(move || {
            for _ in 0..4 {
                let (mut stream, _) = listener.accept().unwrap();
                let headers = BufReader::new(&stream)
                    .lines()
                    .map(Result::unwrap)
                    .take_while(|line| !line.is_empty())
                    .collect::<Vec<_>>()
                    .join("\n")
                    .to_ascii_lowercase();
                assert!(headers.contains("if-range: \"v1\""));
                let range = headers
                    .lines()
                    .find_map(|h| h.strip_prefix("range: bytes="))
                    .unwrap();
                let body = match range {
                    "0-1" => "ab",
                    "2-3" => "cd",
                    "4-5" => "ef",
                    "6-7" => "gh",
                    _ => panic!("unexpected range"),
                };
                write!(stream, "HTTP/1.1 206 Partial Content\r\nConnection: close\r\nContent-Range: bytes {range}/8\r\nETag: \"v1\"\r\nContent-Length: 2\r\n\r\n{body}").unwrap();
            }
        });
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let (_sender, signal) = tokio::sync::watch::channel(false);
        let transfer = Transfer {
            client: fresh_client().unwrap(),
            url,
            cookie: None,
            user_agent: None,
            runtime: runtime.handle().clone(),
            signal,
        };
        let dir = tempfile::tempdir().unwrap();
        let mut output = tempfile::tempfile_in(dir.path()).unwrap();
        transfer
            .parallel(
                &transfer.url,
                8,
                "\"v1\"",
                &mut output,
                dir.path(),
                &|_, _| {},
            )
            .unwrap();
        server.join().unwrap();
        output.rewind().unwrap();
        let mut bytes = Vec::new();
        output.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"abcdefgh");
    }

    #[test]
    fn range_boundaries_cover_the_file_once() {
        assert_eq!(ranges(11), vec![(0, 2), (3, 5), (6, 8), (9, 10)]);
        assert_eq!(ranges(1), vec![(0, 0)]);
        assert!(ranges(0).is_empty());
    }

    #[test]
    fn filenames_stay_inside_download_directory() {
        assert_eq!(filename("../../evil.txt"), "_.._evil.txt");
        assert_eq!(filename("CON.txt"), "_CON.txt");
        assert_eq!(filename(""), "download");
        assert_eq!(filename("aéa.txt"), "aéa.txt");
    }
}

#[cfg(test)]
mod navigation_tests {
    use super::*;

    #[test]
    fn filters_non_web_and_internal_origins() {
        for address in ["https://example.org", "http://192.168.1.5:8080/files"] {
            assert!(allowed_url(&Url::parse(address).unwrap()));
        }
        for address in [
            "file:///tmp/a",
            "javascript:void(0)",
            "https://user:password@example.org/",
            "http://tauri.localhost/",
            "http://localhost:1420/",
            "http://ipc.localhost/",
        ] {
            assert!(!allowed_url(&Url::parse(address).unwrap()));
        }
    }
}

#[test]
fn cancelled_merge_does_not_write_partial_output() {
    let (_, signal) = tokio::sync::watch::channel(true);
    let mut output = Vec::new();
    assert!(copy_counted(&b"part"[..], &mut output, None, &|_, _| {}, &signal).is_err());
    assert!(output.is_empty());
}
