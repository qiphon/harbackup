//! Per-preview loopback endpoint. WebViews can seek using ordinary HTTP without
//! receiving a Baidu credential or buffering a whole response in the IPC layer.
use super::{DriveSource, permitted};
use axum::body::Bytes;
use axum::{
    Router,
    body::Body,
    extract::State,
    http::{HeaderMap, Method, Response, StatusCode, header},
    routing::get,
};
use futures_util::stream;
use std::{
    collections::BTreeMap,
    io,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    net::TcpListener,
    sync::{mpsc, watch},
};
use url::Url;

// A range may take several minutes to arrive over a slow mobile network.
// Limit idle reads and header requests, not the total playback duration.
const VIDEO_REQUEST_TIMEOUT: Duration = Duration::from_secs(300);

fn request_timeout(mime: &str) -> Duration {
    if mime.starts_with("video/") {
        VIDEO_REQUEST_TIMEOUT
    } else {
        Duration::from_secs(20)
    }
}

pub struct Playback {
    video: Video,
    url: String,
    // Dropping the only sender wakes both the listener and live transfers.
    _lifetime: watch::Sender<()>,
}

#[derive(Clone)]
struct Video {
    cache: Arc<std::sync::OnceLock<VideoCache>>,
    authority: String,
    link: Url,
    size: u64,
    mime: &'static str,
    client: reqwest::Client,
    closed: watch::Receiver<()>,
}

impl Playback {
    pub fn url(&self) -> &str {
        &self.url
    }

    pub async fn start(source: &DriveSource, mime: &'static str, ticket: &str) -> io::Result<Self> {
        if ticket.len() < 32 || !ticket.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
            return Err(io::Error::other("invalid ticket"));
        }
        let socket = TcpListener::bind(("127.0.0.1", 0)).await?;
        let authority = socket.local_addr()?.to_string();
        let path = format!("/{ticket}");
        let url = format!("http://{authority}{path}");
        let (lifetime, mut closed) = watch::channel(());
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(if mime.starts_with("video/") {
                60
            } else {
                10
            }))
            .read_timeout(request_timeout(mime))
            .build()
            .map_err(|_| io::Error::other("video client"))?;
        let video = Video {
            cache: Default::default(),
            authority,
            link: source.link.clone(),
            size: source.size(),
            mime,
            client,
            closed: closed.clone(),
        };
        let router = Router::new()
            .route(&path, get(serve))
            .with_state(video.clone());
        tokio::spawn(async move {
            let _ = axum::serve(socket, router)
                .with_graceful_shutdown(async move {
                    let _ = closed.changed().await;
                })
                .await;
        });
        Ok(Self {
            url,
            video,
            _lifetime: lifetime,
        })
    }
}

fn range(value: &str, size: u64) -> Option<(u64, u64)> {
    let last = size.checked_sub(1)?;
    let (from, to) = value.strip_prefix("bytes=")?.split_once('-')?;
    let (start, end) = if from.is_empty() {
        (size.saturating_sub(to.parse().ok()?), last)
    } else {
        (
            from.parse().ok()?,
            if to.is_empty() {
                last
            } else {
                last.min(to.parse().ok()?)
            },
        )
    };
    (start <= end).then_some((start, end))
}

// A CDN may return only the first part of a valid range. Track what the
// current response covers separately from the range promised to the player.
struct Part {
    response: reqwest::Response,
    skip: u64,
    stop: u64,
}

fn partial_end(value: &str, start: u64, size: u64) -> Option<u64> {
    let (unit, value) = value.trim().split_once(' ')?;
    let (span, total) = value.trim().split_once('/')?;
    let (from, to) = span.split_once('-')?;
    let last: u64 = to.parse().ok()?;
    (unit.eq_ignore_ascii_case("bytes")
        && from.parse::<u64>().ok()? == start
        && total.parse::<u64>().ok()? == size
        && start <= last
        && last < size)
        .then_some(last)
}

// A player normally asks for 0- and then seeks to the MP4 index near EOF.
// Keep CDN requests small without shortening the HTTP response to the player.
const WINDOW: u64 = 2 * 1024 * 1024;

async fn upstream(video: &Video, start: u64, end: u64) -> Option<Part> {
    let mut link = video.link.clone();
    let limit = end.min(start.saturating_add(WINDOW - 1));
    let mut range = Some(format!("bytes={start}-{limit}"));
    let mut try_open_end = start >= WINDOW;
    for _ in 0..8 {
        let request = video
            .client
            .get(link.clone())
            .header(header::USER_AGENT, "pan.baidu.com")
            .header(header::ACCEPT_ENCODING, "identity");
        let response = if let Some(value) = &range {
            request.header(header::RANGE, value)
        } else {
            request
        }
        .send()
        .await
        .ok()?;
        if response.status().is_redirection() {
            let location = response.headers().get(header::LOCATION)?.to_str().ok()?;
            let mut next = link.join(location).ok()?;
            if next.scheme() == "http" {
                next.set_scheme("https").ok()?;
            }
            if !permitted(&next) {
                return None;
            }
            // A redirector may reject Range while the storage host supports it.
            if range.is_none() {
                range = Some(format!("bytes={start}-{limit}"));
            }
            link = next;
            continue;
        }
        let refused = matches!(response.status().as_u16(), 400 | 403 | 416);
        // Some hosts ignore bounded ranges. Try an open-ended seek before
        // discarding potentially gigabytes from a whole-file response.
        if try_open_end && (refused || response.status() == StatusCode::OK) {
            try_open_end = false;
            range = Some(format!("bytes={start}-"));
            continue;
        }
        if range.is_some() && refused {
            range = None;
            continue;
        }
        let headers = response.headers();
        let mime = headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_ascii_lowercase();
        if mime.starts_with("text/")
            || mime.starts_with("application/json")
            || headers
                .get(header::CONTENT_ENCODING)
                .is_some_and(|v| v != "identity")
        {
            return None;
        }
        let (skip, last) = match response.status() {
            StatusCode::PARTIAL_CONTENT => {
                let last = partial_end(
                    headers.get(header::CONTENT_RANGE)?.to_str().ok()?,
                    start,
                    video.size,
                )?;
                if response
                    .content_length()
                    .is_some_and(|len| len != last - start + 1)
                {
                    return None;
                }
                (0, last.min(end))
            }
            // Whole-file responses can be chunked. If length is unknown,
            // require a media type and use the size from the file metadata.
            StatusCode::OK
                if !headers.contains_key(header::CONTENT_RANGE)
                    && match response.content_length() {
                        Some(length) => length == video.size,
                        None => {
                            mime.starts_with("audio/")
                                || (video.mime.starts_with("image/") && mime.starts_with("image/"))
                                || mime.starts_with("video/")
                                || mime.starts_with("application/octet-stream")
                        }
                    } =>
            {
                (start, end)
            }
            _ => return None,
        };
        return Some(Part {
            response,
            skip,
            stop: last + 1,
        });
    }
    None
}

async fn fetch_part(video: &Video, start: u64, end: u64) -> Result<Part, StatusCode> {
    tokio::time::timeout(request_timeout(video.mime), upstream(video, start, end))
        .await
        .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
        .ok_or(StatusCode::BAD_GATEWAY)
}

type LocalFile = Arc<std::sync::Mutex<std::fs::File>>;

// Bound each cache transfer. A seek need not be aligned to this size.
const CACHE_BLOCK: u64 = 512 * 1024;

#[derive(Clone)]
struct VideoCache {
    file: LocalFile,
    // Each start offset maps to its contiguous, successfully written prefix.
    // A CDN ignoring Range has a single entry covering the whole video.
    ends: watch::Receiver<BTreeMap<u64, u64>>,
    requests: mpsc::Sender<u64>,
}

// Disjoint, not-yet-scheduled byte intervals with exclusive ends. Reserve a
// seek at its exact offset, leaving any gap for the background reader.
struct Queue {
    gaps: BTreeMap<u64, u64>,
}

impl Queue {
    fn new(start: u64, size: u64) -> Self {
        let mut gaps = BTreeMap::new();
        if start < size {
            gaps.insert(start, size);
        }
        Self { gaps }
    }

    fn take(&mut self, requested: Option<u64>) -> Option<std::ops::Range<u64>> {
        let (&left, &right) = match requested {
            Some(pos) => self.gaps.range(..=pos).next_back()?,
            None => self.gaps.first_key_value()?,
        };
        let start = requested.unwrap_or(left);
        if start >= right {
            return None;
        }
        let stop = start.saturating_add(CACHE_BLOCK).min(right);
        self.gaps.remove(&left);
        if left < start {
            self.gaps.insert(left, start);
        }
        if stop < right {
            self.gaps.insert(stop, right);
        }
        Some(start..stop)
    }
}

// A non-fast-start MP4 commonly places moov immediately after mdat. Follow
// top-level box sizes only, never search for tags in compressed video data.
// The hint only changes download order. The player still parses the original file.
fn mp4_index_hint(head: &[u8], size: u64) -> Option<u64> {
    let mut offset = 0usize;
    loop {
        let header = head.get(offset..)?.get(..8)?;
        let len = u32::from_be_bytes(header[..4].try_into().ok()?);
        let len = match len {
            1 => {
                let extended = head.get(offset + 8..)?.get(..8)?;
                let len = u64::from_be_bytes(extended.try_into().ok()?);
                if len < 16 {
                    return None;
                }
                len
            }
            8.. => u64::from(len),
            _ => return None,
        };
        let next = (offset as u64).checked_add(len)?;
        match &header[4..] {
            b"moov" | b"moof" => return None,
            b"mdat" => {
                return (next >= CACHE_BLOCK && size.checked_sub(next)? >= 8).then_some(next);
            }
            b"ftyp" | b"wide" | b"free" | b"skip" | b"uuid" => offset = next.try_into().ok()?,
            _ => return None,
        }
    }
}

// Reuse the storage endpoint resolved by the first validated byte range.
// Signed links may expire or be range-specific. Retry via the original link.
async fn cache_range(video: &Video, endpoint: &Url, start: u64, end: u64) -> io::Result<Part> {
    if endpoint != &video.link {
        let mut direct = video.clone();
        direct.link = endpoint.clone();
        if let Ok(part) = fetch_part(&direct, start, end).await
            && part.response.status() == StatusCode::PARTIAL_CONTENT
        {
            return Ok(part);
        }
    }
    fetch_part(video, start, end)
        .await
        .map_err(|_| io::Error::other("range unavailable"))
}

impl Playback {
    // Reserve the cache synchronously, before handing the URL to the player.
    // The first HTTP probe and the background transfer share one upstream read.
    pub fn cache_video<F: Fn(u64, u64) + Send + Sync + 'static>(
        &self,
        file: std::fs::File,
        progress: F,
    ) -> impl Future<Output = io::Result<()>> + Send + use<F> {
        let video = self.video.clone();
        let (publish, ends) = watch::channel(BTreeMap::new());
        let (requests, pending) = mpsc::channel(16);
        let file = Arc::new(std::sync::Mutex::new(file));
        let registered = video.mime.starts_with("video/")
            && video.size > 0
            && video
                .cache
                .set(VideoCache {
                    file: file.clone(),
                    ends,
                    requests,
                })
                .is_ok();
        async move {
            if !registered {
                return Err(io::Error::other("invalid video or already caching"));
            }
            let mut closed = video.closed.clone();
            tokio::select! {
                biased;
                _ = closed.changed() => Err(io::Error::other("preview closed")),
                result = fill_cache(video, file, publish, pending, progress) => result,
            }
        }
    }
}

async fn fill_cache(
    video: Video,
    file: LocalFile,
    publish: watch::Sender<BTreeMap<u64, u64>>,
    mut pending: mpsc::Receiver<u64>,
    progress: impl Fn(u64, u64) + Send + Sync,
) -> io::Result<()> {
    use futures_util::StreamExt;
    let size = video.size;
    progress(0, size);
    let mut first = fetch_part(&video, 0, size.min(CACHE_BLOCK) - 1)
        .await
        .map_err(|_| io::Error::other("video unavailable"))?;
    // A validated 200 response already carries the whole file. Never start
    // another transfer for a seek in this case.
    let span = if first.response.status() == StatusCode::OK {
        first.stop = size;
        size
    } else {
        CACHE_BLOCK
    };
    let endpoint = first.response.url().clone();
    let written = AtomicU64::new(0);
    let download = |bytes: std::ops::Range<u64>, initial: Option<Part>| {
        let video = video.clone();
        let endpoint = &endpoint;
        let file = &file;
        let publish = &publish;
        let written = &written;
        async move {
            let start = bytes.start;
            let end = bytes.end - 1;
            let mut probe = (start == 0
                && span < size
                && matches!(video.mime, "video/mp4" | "video/quicktime" | "video/3gpp"))
            .then(Vec::new);
            let part = match initial {
                Some(part) => part,
                None => cache_range(&video, endpoint, start, end).await?,
            };
            let mut reader = Reader {
                video,
                source: Input::Network(part),
                cursor: start,
                end,
                retries: 0,
            };
            while reader.cursor <= end {
                let offset = reader.cursor;
                let data = reader.batch(offset == start || offset < 64 * 1024).await?;
                if let Some(head) = &mut probe {
                    const LIMIT: usize = 4096;
                    head.extend_from_slice(&data[..data.len().min(LIMIT - head.len())]);
                    if let Some(pos) = mp4_index_hint(head, size) {
                        // Use the same queue as a player seek so racing reads
                        // never start a second download of the same bytes.
                        if let Some(cache) = reader.video.cache.get() {
                            // Chromium probes the containing 32 KiB media block.
                            // Include that prefix to avoid a separate round trip.
                            const BLOCK: u64 = 32 * 1024;
                            let _ = cache.requests.try_send(pos - pos % BLOCK);
                        }
                        probe = None;
                    } else if head.len() == LIMIT {
                        probe = None;
                    }
                }
                let output = file.clone();
                tokio::task::spawn_blocking(move || {
                    use std::io::{Seek, SeekFrom, Write};
                    let mut out = output
                        .lock()
                        .map_err(|_| io::Error::other("cache unavailable"))?;
                    out.seek(SeekFrom::Start(offset))?;
                    out.write_all(&data)
                })
                .await
                .map_err(io::Error::other)??;
                publish.send_modify(|ends| {
                    ends.insert(start, reader.cursor);
                });
                written.fetch_add(reader.cursor - offset, Ordering::Relaxed);
            }
            Ok::<_, io::Error>(start)
        }
    };
    let first_end = span.min(size);
    let mut queue = Queue::new(first_end, size);
    let mut active = stream::FuturesUnordered::new();
    active.push(download(0..first_end, Some(first)));
    let mut reports = tokio::time::interval(Duration::from_millis(250));
    let mut reported = 0;
    // An index probe may finish before the first block. Do not let that
    // start a background download competing with the initial video data.
    let mut head_complete = false;
    while !active.is_empty() {
        tokio::select! {
            Some(pos) = pending.recv(), if active.len() < 3 => {
                if let Some(bytes) = queue.take(Some(pos)) {
                    active.push(download(bytes, None));
                }
            }
            Some(result) = active.next() => {
                head_complete |= result? == 0;
                while head_complete && active.len() < 2 {
                    let Some(bytes) = queue.take(None) else { break };
                    active.push(download(bytes, None));
                }
            }
            _ = reports.tick() => {
                let done = written.load(Ordering::Relaxed);
                if done > reported && done < size {
                    progress(done, size);
                    reported = done;
                }
            }
        }
    }
    progress(size, size);
    Ok(())
}

impl VideoCache {
    async fn read(&mut self, pos: u64, end: u64) -> io::Result<Bytes> {
        use std::io::{Read, Seek, SeekFrom};
        let mut requested = false;
        let stop = loop {
            let ready = self
                .ends
                .borrow_and_update()
                .range(..=pos)
                .next_back()
                .map(|(_, &stop)| stop)
                .unwrap_or(0);
            if ready > pos {
                break ready;
            }
            // Queue each miss once. A full seek queue must never prevent
            // reading a byte the current transfers just finished writing.
            tokio::select! {
                biased;
                result = self.ends.changed() => {
                    result.map_err(|_| io::Error::other("cache interrupted"))?;
                }
                _ = self.requests.send(pos), if !requested => {
                    requested = true;
                }
            }
        };
        let len = (end - pos + 1).min(stop - pos).min(256 * 1024) as usize;
        let input = self.file.clone();
        tokio::task::spawn_blocking(move || {
            let mut data = vec![0; len];
            let mut f = input
                .lock()
                .map_err(|_| io::Error::other("cache unavailable"))?;
            f.seek(SeekFrom::Start(pos))?;
            f.read_exact(&mut data)?;
            Ok::<_, io::Error>(Bytes::from(data))
        })
        .await
        .map_err(io::Error::other)?
    }
}

enum Input {
    Cache(VideoCache),
    Network(Part),
}

struct Reader {
    video: Video,
    source: Input,
    cursor: u64,
    end: u64,
    retries: u8,
}

impl Reader {
    fn body(self) -> Body {
        let closed = self.video.closed.clone();
        let chunks = stream::try_unfold((self, closed), |(mut reader, mut closed)| async move {
            let bytes = tokio::select! {
                biased;
                _ = closed.changed() => return Err(io::Error::other("preview closed")),
                part = reader.next() => part?,
            };
            Ok::<_, io::Error>(bytes.map(|data| (data, (reader, closed))))
        });
        Body::from_stream(chunks)
    }

    // Publish the startup bytes and the first packet of each seek immediately.
    // Coalesce later writes without waiting indefinitely on a slow network.
    async fn batch(&mut self, immediate: bool) -> io::Result<Vec<u8>> {
        let packet = self
            .next()
            .await?
            .ok_or_else(|| io::Error::other("short video"))?;
        let mut data = packet.to_vec();
        if !immediate {
            let deadline = tokio::time::Instant::now() + Duration::from_millis(40);
            while data.len() < 128 * 1024
                && matches!(&self.source, Input::Network(part) if self.cursor < part.stop)
            {
                let Ok(next) = tokio::time::timeout_at(deadline, self.next()).await else {
                    break;
                };
                let Some(bytes) = next? else { break };
                data.extend_from_slice(&bytes);
            }
        }
        Ok(data)
    }

    async fn next(&mut self) -> io::Result<Option<Bytes>> {
        while self.cursor <= self.end {
            let part = match &mut self.source {
                Input::Cache(cache) => {
                    if let Ok(bytes) = cache.read(self.cursor, self.end).await {
                        self.cursor += bytes.len() as u64;
                        return Ok(Some(bytes));
                    }
                    // Storage full or cache worker stopped. Resume at exactly
                    // the first missing byte, without restarting the player.
                    let part = fetch_part(&self.video, self.cursor, self.end)
                        .await
                        .map_err(|_| io::Error::other("video unavailable"))?;
                    self.source = Input::Network(part);
                    continue;
                }
                Input::Network(part) => part,
            };
            if self.cursor == part.stop {
                *part = fetch_part(&self.video, self.cursor, self.end)
                    .await
                    .map_err(|_| io::Error::other("next range unavailable"))?;
            }
            let mut bytes = match part.response.chunk().await {
                Ok(Some(data)) => data,
                _ if self.retries < 2 => {
                    self.retries += 1;
                    part.stop = self.cursor;
                    continue;
                }
                _ => return Err(io::Error::other("media stream interrupted")),
            };
            if part.skip > 0 {
                let discard = part.skip.min(bytes.len() as u64) as usize;
                part.skip -= discard as u64;
                bytes = bytes.slice(discard..);
            }
            if bytes.is_empty() {
                continue;
            }
            let take = (bytes.len() as u64).min(part.stop - self.cursor);
            bytes.truncate(take as usize);
            self.cursor += take;
            return Ok(Some(bytes));
        }
        Ok(None)
    }
}

async fn serve(
    State(video): State<Video>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response<Body>, StatusCode> {
    if headers.get(header::HOST).and_then(|h| h.to_str().ok()) != Some(video.authority.as_str())
        || video.closed.has_changed().is_err()
    {
        return Err(StatusCode::NOT_FOUND);
    }
    let size = video.size;
    let mut builder = Response::builder()
        .header(header::CONTENT_TYPE, video.mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "no-store")
        .header("X-Content-Type-Options", "nosniff");
    // The bundled player reads ranges in a Web Worker. Keep the ticket private
    // to the app's origins and expose the total length for seeking.
    if let Some(origin) = headers.get(header::ORIGIN)
        && matches!(
            origin.to_str().ok(),
            Some(
                "tauri://localhost"
                    | "http://tauri.localhost"
                    | "https://tauri.localhost"
                    | "http://localhost:1420"
            )
        )
    {
        builder = builder
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone())
            .header(header::ACCESS_CONTROL_EXPOSE_HEADERS, "Content-Range")
            .header(header::VARY, "Origin");
    }
    let (start, end) = if let Some(raw) = headers.get(header::RANGE) {
        let Some((a, b)) = raw.to_str().ok().and_then(|v| range(v, size)) else {
            return Ok(builder
                .status(416)
                .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                .body(Body::empty())
                .unwrap());
        };
        builder = builder
            .status(206)
            .header(header::CONTENT_RANGE, format!("bytes {a}-{b}/{size}"));
        (a, b)
    } else {
        (0, size.checked_sub(1).ok_or(StatusCode::NOT_FOUND)?)
    };
    let length = end - start + 1;
    let builder = builder.header(header::CONTENT_LENGTH, length);
    if method == Method::HEAD {
        return Ok(builder.body(Body::empty()).unwrap());
    }
    let source = if let Some(cache) = video.cache.get() {
        Input::Cache(cache.clone())
    } else {
        let mut closed = video.closed.clone();
        let part = tokio::select! {
            _ = closed.changed() => return Err(StatusCode::GONE),
            result = fetch_part(&video, start, end) => result?,
        };
        Input::Network(part)
    };
    let reader = Reader {
        video,
        source,
        cursor: start,
        end,
        retries: 0,
    };
    Ok(builder.body(reader.body()).unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::download::Metadata;

    async fn session(link: Url, size: u64) -> Playback {
        session_with_mime(link, size, "video/mp4").await
    }

    async fn session_with_mime(link: Url, size: u64, mime: &'static str) -> Playback {
        let source = DriveSource {
            entry: Metadata {
                fs_id: 1,
                path: "/movie.mp4".into(),
                size,
                dlink: String::new(),
                md5: None,
            },
            link,
        };
        Playback::start(&source, mime, "0123456789abcdef0123456789abcdef")
            .await
            .unwrap()
    }

    fn cache_file() -> (std::path::PathBuf, std::fs::File) {
        let path = std::env::temp_dir().join(format!(
            "autobackup-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let file = std::fs::File::options()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&path)
            .unwrap();
        (path, file)
    }

    #[test]
    fn seek_priority_visits_each_range_once() {
        let n = CACHE_BLOCK;
        let mut q = Queue::new(0, 8 * n);
        for pos in [0, 7 * n, 5 * n] {
            assert_eq!(q.take(Some(pos)), Some(pos..pos + n));
        }
        for pos in [5 * n, 7 * n, 0, u64::MAX] {
            assert_eq!(q.take(Some(pos)), None);
        }
        let order = std::iter::from_fn(|| q.take(None))
            .map(|r| r.start / n)
            .collect::<Vec<_>>();
        assert_eq!(order, [1, 2, 3, 4, 6]);
    }

    #[test]
    fn seeks_split_only_unreserved_bytes_and_background_fills_every_gap_once() {
        let n = CACHE_BLOCK;
        let mut q = Queue::new(n, 6 * n);
        let mut parts = Vec::new();
        for pos in [
            3 * n + 7,
            3 * n - 3,
            6 * n - 5,
            n + 1,
            4 * n + 1,
            0,
            n - 1,
            6 * n,
            u64::MAX,
        ] {
            if let Some(r) = q.take(Some(pos)) {
                assert_eq!(r.start, pos);
                assert_eq!(q.take(Some(pos)), None);
                parts.push(r);
            }
        }
        parts.extend(std::iter::from_fn(|| q.take(None)));
        parts.sort_by_key(|r| r.start);
        let mut cursor = n;
        for r in parts {
            assert_eq!(r.start, cursor);
            assert!(!r.is_empty() && r.end - r.start <= n);
            cursor = r.end;
        }
        assert_eq!(cursor, 6 * n);
    }

    #[test]
    fn mp4_probe_handles_extended_sizes_and_ignores_incomplete_or_front_indexes() {
        let mut head = b"\0\0\0\x08wide\0\0\0\x01mdat".to_vec();
        let large = 1_u64 << 33;
        head.extend_from_slice(&large.to_be_bytes());
        for end in 0..head.len() {
            assert_eq!(mp4_index_hint(&head[..end], large + 64), None);
        }
        assert_eq!(mp4_index_hint(&head, large + 64), Some(8 + large));
        assert_eq!(mp4_index_hint(&head, large + 8), None);
        head[4..8].copy_from_slice(b"moov");
        assert_eq!(mp4_index_hint(&head, large + 64), None);
        head[4..8].copy_from_slice(b"free");
        head[16..].copy_from_slice(&u64::MAX.to_be_bytes());
        assert_eq!(mp4_index_hint(&head, u64::MAX), None);
        assert_eq!(mp4_index_hint(b"\0\0\0\0mdat", u64::MAX), None);
    }

    #[tokio::test]
    async fn partial_cache_waits_for_missing_bytes_and_wakes_on_close() {
        use futures_util::StreamExt;
        use std::io::Write;
        let (path, mut file) = cache_file();
        file.write_all(b"abcdWXYZ").unwrap();
        let (tx, ends) = watch::channel(BTreeMap::from([(0, 2)]));
        let playback = session("http://127.0.0.1/video".parse().unwrap(), 8).await;
        let (requests, mut pending) = mpsc::channel(4);
        let cache = VideoCache {
            file: Arc::new(std::sync::Mutex::new(file)),
            ends,
            requests,
        };
        let reader = Reader {
            video: playback.video.clone(),
            source: Input::Cache(cache),
            cursor: 0,
            end: 7,
            retries: 0,
        };
        let mut body = reader.body().into_data_stream();
        assert_eq!(body.next().await.unwrap().unwrap(), "ab");
        assert!(
            tokio::time::timeout(Duration::from_millis(10), body.next())
                .await
                .is_err()
        );
        tx.send_modify(|m| {
            m.insert(0, 4);
        });
        assert_eq!(body.next().await.unwrap().unwrap(), "cd");
        assert!(
            tokio::time::timeout(Duration::from_millis(10), body.next())
                .await
                .is_err()
        );
        assert_eq!(pending.try_recv().unwrap(), 2);
        drop(playback);
        assert!(body.next().await.unwrap().is_err());
        drop(body);
        std::fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn cache_serves_probe_and_seek_while_first_block_is_stalled() {
        use futures_util::StreamExt;
        const SIZE: u64 = 16 * 1024 * 1024;
        const SEEK: u64 = 8 * 1024 * 1024 + 412_345;

        let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let link = format!("http://{}/video", socket.local_addr().unwrap());
        let hits = Arc::new(AtomicU64::new(0));
        let counter = hits.clone();
        let router = Router::new().route(
            "/video",
            get(move |headers: HeaderMap| {
                let hits = counter.clone();
                async move {
                    let (start, end) = range(headers["range"].to_str().unwrap(), SIZE).unwrap();
                    let len = (end - start + 1) as usize;
                    let body = if start == 0 {
                        hits.fetch_add(1, Ordering::Relaxed);
                        let prefix = Bytes::from(vec![b'h'; len.min(4096)]);
                        let first = stream::once(async move { Ok::<_, io::Error>(prefix) });
                        Body::from_stream(first.chain(stream::pending()))
                    } else if start == SEEK {
                        Body::from(vec![b's'; len])
                    } else {
                        // No bandwidth for the unrelated bytes preceding the seek.
                        Body::from_stream(stream::pending::<Result<Bytes, io::Error>>())
                    };
                    Response::builder()
                        .status(206)
                        .header("content-range", format!("bytes {start}-{end}/{SIZE}"))
                        .body(body)
                        .unwrap()
                }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(socket, router).await.unwrap() });
        let playback = session(link.parse().unwrap(), SIZE).await;
        let (path, file) = cache_file();
        let http = reqwest::Client::new();
        let task = tokio::spawn(playback.cache_video(file, |_, _| {}));
        for (start, end, byte) in [(0, 0, b'h'), (0, 4095, b'h'), (SEEK, SEEK + 3, b's')] {
            let response = http
                .get(playback.url())
                .header("range", format!("bytes={start}-{end}"))
                .timeout(Duration::from_secs(1))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), 206);
            let bytes = response.bytes().await.unwrap();
            assert_eq!(&bytes[..], vec![byte; (end - start + 1) as usize]);
        }
        assert_eq!(hits.load(Ordering::Relaxed), 1);
        assert!(!task.is_finished());
        drop(playback);
        let result = tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap();
        assert!(result.is_err());
        server.abort();
        std::fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn mp4_index_is_requested_before_the_player_seeks_or_the_first_block_finishes() {
        use futures_util::StreamExt;
        const INDEX: u64 = 4 * CACHE_BLOCK + 390_123;
        const PROBE: u64 = (INDEX / 32768) * 32768;
        const SIZE: u64 = INDEX + 8;
        let (tx, mut rx) = mpsc::unbounded_channel();
        let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let link = format!("http://{}/video", socket.local_addr().unwrap());
        let router = Router::new().route(
            "/video",
            get(move |headers: HeaderMap| {
                let tx = tx.clone();
                async move {
                    let (start, end) = range(headers["range"].to_str().unwrap(), SIZE).unwrap();
                    let _ = tx.send((start, end));
                    let body = match start {
                        0 => {
                            let mut head = b"\0\0\0\x10ftypisom0000".to_vec();
                            head.extend_from_slice(&((INDEX - 16) as u32).to_be_bytes());
                            head.extend_from_slice(b"mdat");
                            Body::from_stream(
                                stream::once(async { Ok::<_, io::Error>(head) })
                                    .chain(stream::pending()),
                            )
                        }
                        PROBE => {
                            let mut tail = vec![0; (INDEX - PROBE) as usize];
                            tail.extend_from_slice(b"\0\0\0\x08moov");
                            Body::from(tail)
                        }
                        _ => Body::from_stream(stream::pending::<Result<Bytes, io::Error>>()),
                    };
                    Response::builder()
                        .status(206)
                        .header("content-range", format!("bytes {start}-{end}/{SIZE}"))
                        .body(body)
                        .unwrap()
                }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(socket, router).await.unwrap() });
        let playback = session(link.parse().unwrap(), SIZE).await;
        let (path, file) = cache_file();
        let task = tokio::spawn(playback.cache_video(file, |_, _| {}));
        assert_eq!(rx.recv().await, Some((0, CACHE_BLOCK - 1)));
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), rx.recv())
                .await
                .unwrap(),
            Some((PROBE, SIZE - 1))
        );
        let response = reqwest::Client::new()
            .get(playback.url())
            .header("range", format!("bytes={INDEX}-"))
            .timeout(Duration::from_secs(1))
            .send()
            .await
            .unwrap();
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"\0\0\0\x08moov");
        drop(playback);
        assert!(task.await.unwrap().is_err());
        server.abort();
        std::fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn interrupted_cache_resumes_at_first_missing_byte() {
        use std::io::Write;
        let mut mock = mockito::Server::new_async().await;
        let remainder = mock
            .mock("GET", "/video")
            .match_header("range", "bytes=4-7")
            .with_status(206)
            .with_header("content-range", "bytes 4-7/8")
            .with_body("moov")
            .expect(1)
            .create_async()
            .await;
        let playback = session(format!("{}/video", mock.url()).parse().unwrap(), 8).await;
        let (path, mut file) = cache_file();
        file.write_all(b"ftyp").unwrap();
        let (_, ends) = watch::channel(BTreeMap::from([(0, 4)]));
        let (requests, _) = mpsc::channel(1);
        let cache = VideoCache {
            file: Arc::new(std::sync::Mutex::new(file)),
            ends,
            requests,
        };
        assert!(playback.video.cache.set(cache).is_ok());
        let response = reqwest::get(playback.url()).await.unwrap();
        assert_eq!(response.content_length(), Some(8));
        assert_eq!(response.bytes().await.unwrap(), "ftypmoov");
        remainder.assert_async().await;
        drop(playback);
        std::fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn falls_back_to_upstream_after_cache_write_failure() {
        let mut mock = mockito::Server::new_async().await;
        let source = mock
            .mock("GET", "/video")
            .match_header("range", "bytes=0-3")
            .with_status(206)
            .with_header("content-range", "bytes 0-3/4")
            .with_body("ftyp")
            .expect(2)
            .create_async()
            .await;
        let playback = session(format!("{}/video", mock.url()).parse().unwrap(), 4).await;
        let (path, file) = cache_file();
        drop(file);
        let read_only = std::fs::File::open(&path).unwrap();
        assert!(playback.cache_video(read_only, |_, _| {}).await.is_err());

        let response = reqwest::Client::new()
            .get(playback.url())
            .header("range", "bytes=0-3")
            .timeout(Duration::from_secs(1))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(response.bytes().await.unwrap(), "ftyp");
        source.assert_async().await;
        drop(playback);
        std::fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn cache_serves_cross_boundary_seek_without_redownloading() {
        let mut mock = mockito::Server::new_async().await;
        let size = CACHE_BLOCK + 4;
        let head = mock
            .mock("GET", "/video")
            .match_header("range", format!("bytes=0-{}", CACHE_BLOCK - 1).as_str())
            .with_status(206)
            .with_header(
                "content-range",
                &format!("bytes 0-{}/{size}", CACHE_BLOCK - 1),
            )
            .with_body(vec![b'x'; CACHE_BLOCK as usize])
            .expect(1)
            .create_async()
            .await;
        let tail = mock
            .mock("GET", "/video")
            .match_header(
                "range",
                format!("bytes={CACHE_BLOCK}-{}", size - 1).as_str(),
            )
            .with_status(206)
            .with_header(
                "content-range",
                &format!("bytes {CACHE_BLOCK}-{}/{size}", size - 1),
            )
            .with_body("tail")
            .expect(1)
            .create_async()
            .await;
        let playback = session(format!("{}/video", mock.url()).parse().unwrap(), size).await;
        let (path, file) = cache_file();
        let (tx, rx) = std::sync::mpsc::channel();
        playback
            .cache_video(file, move |n, total| tx.send((n, total)).unwrap())
            .await
            .unwrap();
        assert_eq!(rx.try_iter().last(), Some((size, size)));
        let response = reqwest::Client::new()
            .get(playback.url())
            .header("range", format!("bytes={}-", CACHE_BLOCK - 2))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(&response.bytes().await.unwrap()[..], b"xxtail");
        head.assert_async().await;
        tail.assert_async().await;
        drop(playback);
        std::fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn whole_file_cache_uses_single_request_and_stops_on_close() {
        let mut mock = mockito::Server::new_async().await;
        let size = WINDOW + 1;
        let whole = mock
            .mock("GET", "/video")
            .with_body(vec![42; size as usize])
            .expect(1)
            .create_async()
            .await;
        let playback = session(format!("{}/video", mock.url()).parse().unwrap(), size).await;
        let (path, file) = cache_file();
        playback.cache_video(file, |_, _| {}).await.unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().len(), size);
        let task = playback.cache_video(std::fs::File::open(&path).unwrap(), |_, _| {});
        drop(playback);
        assert!(task.await.is_err());
        whole.assert_async().await;
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn video_timeout_allows_slow_mobile_reads_without_extending_other_media() {
        assert_eq!(request_timeout("video/mp4"), Duration::from_secs(300));
        assert_eq!(
            request_timeout("video/x-matroska"),
            Duration::from_secs(300)
        );
        assert_eq!(request_timeout("image/jpeg"), Duration::from_secs(20));
        assert_eq!(request_timeout("audio/mpeg"), Duration::from_secs(20));
    }

    #[tokio::test]
    async fn large_video_uses_bounded_reads_and_seeks_to_trailing_index() {
        let mut mock = mockito::Server::new_async().await;
        let size = WINDOW * 500;
        let first = mock
            .mock("GET", "/video")
            .match_header("range", format!("bytes=0-{}", WINDOW - 1).as_str())
            .with_status(206)
            .with_header("content-range", &format!("bytes 0-3/{size}"))
            .with_body("ftyp")
            .create_async()
            .await;
        let start = size - 4;
        let ignored = mock
            .mock("GET", "/video")
            .match_header("range", format!("bytes={start}-{}", size - 1).as_str())
            .with_status(200)
            .with_header("content-length", &size.to_string())
            .create_async()
            .await;
        let tail = mock
            .mock("GET", "/video")
            .match_header("range", format!("bytes={start}-").as_str())
            .with_status(206)
            .with_header(
                "content-range",
                &format!("bytes {start}-{}/{size}", size - 1),
            )
            .with_body("moov")
            .create_async()
            .await;
        let player = session(format!("{}/video", mock.url()).parse().unwrap(), size).await;
        let http = reqwest::Client::new();
        let mut response = http
            .get(player.url())
            .header("range", "bytes=0-")
            .send()
            .await
            .unwrap();
        assert!(
            !response
                .headers()
                .contains_key("access-control-allow-origin")
        );
        assert_eq!(response.content_length(), Some(size));
        assert_eq!(response.chunk().await.unwrap().unwrap(), "ftyp");
        drop(response);
        let response = http
            .get(player.url())
            .header("range", "bytes=-4")
            .header("origin", "http://tauri.localhost")
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.headers()["access-control-allow-origin"],
            "http://tauri.localhost"
        );
        assert_eq!(
            response.headers()["access-control-expose-headers"],
            "Content-Range"
        );
        assert_eq!(response.status(), 206);
        assert_eq!(response.text().await.unwrap(), "moov");
        first.assert_async().await;
        ignored.assert_async().await;
        tail.assert_async().await;
    }

    #[tokio::test]
    async fn serves_tail_and_rejects_invalid_or_unauthorized_reads() {
        let mut mock = mockito::Server::new_async().await;
        let tail = mock
            .mock("GET", "/media")
            .match_header("range", "bytes=7-9")
            .with_status(206)
            .with_header("content-range", "bytes 7-9/10")
            .with_body("end")
            .create_async()
            .await;
        let player = session(format!("{}/media", mock.url()).parse().unwrap(), 10).await;
        let http = reqwest::Client::new();
        let url = player.url();
        let head = http.head(url).send().await.unwrap();
        assert_eq!(head.headers()["content-length"], "10");
        assert_eq!(head.headers()["accept-ranges"], "bytes");
        assert_eq!(
            http.get(url)
                .header("host", "other")
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
        assert_eq!(
            http.get(format!("{url}1")).send().await.unwrap().status(),
            404
        );
        for invalid in ["bytes=10-", "bytes=0-1,3-4", "bytes=-0"] {
            assert_eq!(
                http.get(url)
                    .header("range", invalid)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                416
            );
        }
        let response = http
            .get(url)
            .header("range", "bytes=-3")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(response.headers()["content-range"], "bytes 7-9/10");
        assert_eq!(response.text().await.unwrap(), "end");
        tail.assert_async().await;
    }

    #[tokio::test]
    async fn streams_before_completion_and_closes_inflight_reads() {
        let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let link = format!("http://{}/video", socket.local_addr().unwrap())
            .parse()
            .unwrap();
        let router = Router::new().route(
            "/video",
            get(|| async {
                let parts = stream::try_unfold(false, |sent| async move {
                    if sent {
                        std::future::pending::<()>().await;
                    }
                    Ok::<_, io::Error>(Some((Bytes::from_static(b"first"), true)))
                });
                Response::builder()
                    .status(206)
                    .header("content-range", "bytes 0-9999999/10000000")
                    .body(Body::from_stream(parts))
                    .unwrap()
            }),
        );
        let server = tokio::spawn(async move { axum::serve(socket, router).await.unwrap() });
        let player = session(link, 10_000_000).await;
        let mut response = reqwest::Client::new()
            .get(player.url())
            .timeout(Duration::from_secs(4))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.content_length(), Some(10_000_000));
        assert_eq!(response.chunk().await.unwrap().unwrap(), "first");
        drop(player);
        let result = tokio::time::timeout(Duration::from_secs(1), response.chunk())
            .await
            .unwrap();
        assert!(result.is_err() || result.unwrap().is_none());
        server.abort();
    }

    #[tokio::test]
    async fn rejects_unrelated_bytes_on_seek() {
        let mut mock = mockito::Server::new_async().await;
        let _bad = mock
            .mock("GET", "/media")
            .with_status(206)
            .with_header("content-range", "bytes 0-2/10")
            .with_body("bad")
            .create_async()
            .await;
        let player = session(format!("{}/media", mock.url()).parse().unwrap(), 10).await;
        let result = reqwest::Client::new()
            .get(player.url())
            .header("range", "bytes=7-")
            .send()
            .await
            .unwrap();
        assert_eq!(result.status(), 502);
    }

    #[tokio::test]
    async fn jpeg_preview_joins_short_ranges_without_a_browser_range() {
        let mut mock = mockito::Server::new_async().await;
        for (start, data) in [(0, [0xff_u8, 0xd8]), (2, [0xff, 0xd9])] {
            mock.mock("GET", "/photo")
                .match_header("range", format!("bytes={start}-3").as_str())
                .with_status(206)
                .with_header("content-range", &format!("bytes {start}-{}/4", start + 1))
                .with_body(data)
                .create_async()
                .await;
        }
        let image = session_with_mime(
            format!("{}/photo", mock.url()).parse().unwrap(),
            4,
            "image/jpeg",
        )
        .await;
        let response = reqwest::get(image.url()).await.unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["content-type"], "image/jpeg");
        assert_eq!(
            &response.bytes().await.unwrap()[..],
            &[0xff, 0xd8, 0xff, 0xd9]
        );
    }

    #[tokio::test]
    async fn stitches_short_cdn_ranges_for_mp4() {
        let mut mock = mockito::Server::new_async().await;
        let mut mocks = Vec::new();
        for (start, end, data) in [(0, 2, "abc"), (3, 5, "def"), (6, 9, "ghij")] {
            mocks.push(
                mock.mock("GET", "/media")
                    .match_header("range", format!("bytes={start}-9").as_str())
                    .with_status(206)
                    .with_header("content-range", &format!("bytes {start}-{end}/10"))
                    .with_body(data)
                    .create_async()
                    .await,
            );
        }
        let player = session(format!("{}/media", mock.url()).parse().unwrap(), 10).await;
        let response = reqwest::Client::new()
            .get(player.url())
            .header("range", "bytes=0-")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(response.headers()["content-range"], "bytes 0-9/10");
        assert_eq!(response.text().await.unwrap(), "abcdefghij");
        for mock in mocks {
            mock.assert_async().await;
        }
    }

    #[tokio::test]
    async fn seeks_in_mp3_when_server_ignores_range() {
        let mut mock = mockito::Server::new_async().await;
        let _full = mock
            .mock("GET", "/song")
            .with_status(200)
            .with_header("content-type", "audio/mpeg")
            .with_body("0123456789")
            .create_async()
            .await;
        let player = session_with_mime(
            format!("{}/song", mock.url()).parse().unwrap(),
            10,
            "audio/mpeg",
        )
        .await;
        let response = reqwest::Client::new()
            .get(player.url())
            .header("range", "bytes=3-6")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(response.headers()["content-type"], "audio/mpeg");
        assert_eq!(response.headers()["content-range"], "bytes 3-6/10");
        assert_eq!(response.text().await.unwrap(), "3456");
    }

    #[tokio::test]
    async fn retries_without_range_when_cdn_refuses_it() {
        let mut mock = mockito::Server::new_async().await;
        let ranged = mock
            .mock("GET", "/media")
            .match_header("range", "bytes=1-3")
            .with_status(416)
            .create_async()
            .await;
        let full = mock
            .mock("GET", "/media")
            .match_header("range", mockito::Matcher::Missing)
            .with_status(200)
            .with_body("abcdef")
            .create_async()
            .await;
        let player = session(format!("{}/media", mock.url()).parse().unwrap(), 6).await;
        let response = reqwest::Client::new()
            .get(player.url())
            .header("range", "bytes=1-3")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(response.text().await.unwrap(), "bcd");
        ranged.assert_async().await;
        full.assert_async().await;
    }

    #[tokio::test]
    async fn does_not_send_baidu_error_pages_to_the_decoder() {
        let mut mock = mockito::Server::new_async().await;
        let _error = mock
            .mock("GET", "/media")
            .with_status(200)
            .with_header("content-type", "application/json; charset=utf-8")
            .with_body("{}")
            .create_async()
            .await;
        let player = session(format!("{}/media", mock.url()).parse().unwrap(), 2).await;
        let response = reqwest::Client::new()
            .get(player.url())
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 502);
    }
}
