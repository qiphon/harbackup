//! Per-preview loopback endpoint. WebViews can seek using ordinary HTTP without
//! receiving a Baidu credential or buffering a whole response in the IPC layer.
use super::{DriveSource, permitted};
use axum::{
    Router,
    body::Body,
    extract::State,
    http::{HeaderMap, Method, Response, StatusCode, header},
    routing::get,
};
use futures_util::stream;
use std::{
    collections::{BTreeSet, HashMap},
    io,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{net::TcpListener, sync::watch};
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
    cache: std::sync::Arc<std::sync::OnceLock<VideoCache>>,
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

type LocalFile = std::sync::Arc<std::sync::Mutex<std::fs::File>>;

#[derive(Clone)]
struct VideoCache {
    file: LocalFile,
    // Only publish a contiguous prefix of each range after write_all succeeds.
    ends: watch::Receiver<HashMap<u64, u64>>,
    priority: Arc<AtomicU64>,
    span: u64,
    closed: watch::Receiver<()>,
}

struct Queue {
    next: u64,
    reserved: BTreeSet<u64>,
}

impl Queue {
    fn take(&mut self, requested: u64, count: u64) -> u64 {
        if requested > self.next && requested < count && self.reserved.insert(requested) {
            return requested;
        }
        while self.reserved.remove(&self.next) {
            self.next += 1;
        }
        self.next += 1;
        self.next - 1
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
    // The future owns only a receiver. Closing the preview drops the sender
    // and cancels all outstanding HTTP reads, including a stalled first byte.
    pub fn cache_video<F: Fn(u64, u64) + Send + Sync + 'static>(
        &self,
        file: std::fs::File,
        progress: F,
    ) -> impl Future<Output = io::Result<()>> + Send + use<F> {
        let video = self.video.clone();
        async move {
            let mut closed = video.closed.clone();
            tokio::select! {
                biased;
                _ = closed.changed() => Err(io::Error::other("preview closed")),
                result = fill_cache(video,file,progress) => result,
            }
        }
    }
}

async fn fill_cache(
    video: Video,
    file: std::fs::File,
    progress: impl Fn(u64, u64) + Send + Sync,
) -> io::Result<()> {
    use futures_util::{StreamExt, TryStreamExt};
    use std::io::{Seek, SeekFrom, Write};
    if !video.mime.starts_with("video/") || video.size == 0 {
        return Err(io::Error::other("invalid video"));
    }
    let size = video.size;
    let local = std::sync::Arc::new(std::sync::Mutex::new(file));
    let first = fetch_part(&video, 0, size - 1)
        .await
        .map_err(|_| io::Error::other("video unavailable"))?;
    // A server ignoring Range must only be downloaded once.
    let span = if first.response.status() == StatusCode::OK {
        size
    } else {
        WINDOW
    };
    let endpoint = first.response.url().clone();
    let count = size.div_ceil(span);
    let (publish, ends) = watch::channel(HashMap::new());
    let priority = Arc::new(AtomicU64::new(u64::MAX));
    let mut queue = Queue {
        next: 0,
        reserved: BTreeSet::new(),
    };
    video
        .cache
        .set(VideoCache {
            file: local.clone(),
            ends,
            priority: priority.clone(),
            span,
            closed: video.closed.clone(),
        })
        .map_err(|_| io::Error::other("already caching"))?;
    let mut first = Some(first);
    let written = std::sync::atomic::AtomicU64::new(0);
    progress(0, size);
    stream::iter(0..count)
        .map(Ok::<_, io::Error>)
        .try_for_each_concurrent(6, |slot| {
            // MP4 metadata often lives at EOF. Later seeks jump the queue.
            let requested = match slot {
                0 => 0,
                1 => count - 1,
                _ => priority.swap(u64::MAX, Ordering::Relaxed),
            };
            let index = queue.take(requested, count);
            let publish = &publish;
            let endpoint = &endpoint;
            let initial = first.take();
            let video = video.clone();
            let local = local.clone();
            let written = &written;
            let progress = &progress;
            async move {
                let start = index * span;
                let end = start.saturating_add(span - 1).min(size - 1);
                let mut part = match initial {
                    Some(part) => part,
                    None => cache_range(&video, endpoint, start, end).await?,
                };
                part.stop = part.stop.min(end + 1);
                let mut reader = Reader {
                    video,
                    part,
                    cursor: start,
                    end,
                    retries: 0,
                };
                let mut offset = start;
                while offset <= end {
                    let batch = if offset == 0 || span == size {
                        256 * 1024
                    } else {
                        WINDOW as usize
                    };
                    let mut data = Vec::with_capacity(batch);
                    while data.len() < batch && reader.cursor <= end {
                        let chunk = reader
                            .next()
                            .await?
                            .ok_or_else(|| io::Error::other("short video"))?;
                        data.extend_from_slice(&chunk);
                    }
                    let len = data.len() as u64;
                    if len == 0 || len > end - offset + 1 {
                        return Err(io::Error::other("bad range length"));
                    }
                    let output = local.clone();
                    tokio::task::spawn_blocking(move || {
                        let mut out = output
                            .lock()
                            .map_err(|_| io::Error::other("cache unavailable"))?;
                        out.seek(SeekFrom::Start(offset))?;
                        out.write_all(&data)
                    })
                    .await
                    .map_err(io::Error::other)??;
                    offset += len;
                    publish.send_modify(|ends| {
                        ends.insert(index, offset);
                    });
                    progress(
                        written.fetch_add(len, std::sync::atomic::Ordering::Relaxed) + len,
                        size,
                    );
                }
                Ok(())
            }
        })
        .await
}

fn cached_body(cache: VideoCache, start: u64, end: u64) -> Body {
    use std::io::{Read, Seek, SeekFrom};
    Body::from_stream(stream::try_unfold(
        (cache, start),
        move |(mut cache, pos)| async move {
            if pos > end {
                return Ok::<_, io::Error>(None);
            }
            let index = pos / cache.span;
            let stop = loop {
                if cache.closed.has_changed().is_err() {
                    return Err(io::Error::other("preview closed"));
                }
                let ready = cache
                    .ends
                    .borrow_and_update()
                    .get(&index)
                    .copied()
                    .unwrap_or(0);
                if ready > pos {
                    break ready;
                }
                cache.priority.store(index, Ordering::Relaxed);
                tokio::select! {
                    _=cache.closed.changed()=>return Err(io::Error::other("preview closed")),
                    result=cache.ends.changed()=>result.map_err(|_|io::Error::other("cache interrupted"))?,
                }
            };
            let len = (end - pos + 1).min(stop - pos).min(256 * 1024) as usize;
            let input = cache.file.clone();
            let bytes = tokio::task::spawn_blocking(move || {
                let mut data = vec![0; len];
                let mut f = input
                    .lock()
                    .map_err(|_| io::Error::other("cache unavailable"))?;
                f.seek(SeekFrom::Start(pos))?;
                f.read_exact(&mut data)?;
                Ok::<_, io::Error>(axum::body::Bytes::from(data))
            })
            .await
            .map_err(io::Error::other)??;
            Ok(Some((bytes, (cache, pos + len as u64))))
        },
    ))
}

struct Reader {
    video: Video,
    part: Part,
    cursor: u64,
    end: u64,
    retries: u8,
}

impl Reader {
    async fn next(&mut self) -> io::Result<Option<axum::body::Bytes>> {
        while self.cursor <= self.end {
            if self.cursor == self.part.stop {
                self.part = fetch_part(&self.video, self.cursor, self.end)
                    .await
                    .map_err(|_| io::Error::other("next range unavailable"))?;
            }
            let mut bytes = match self.part.response.chunk().await {
                Ok(Some(data)) => data,
                _ if self.retries < 2 => {
                    self.retries += 1;
                    self.part.stop = self.cursor;
                    continue;
                }
                _ => return Err(io::Error::other("media stream interrupted")),
            };
            if self.part.skip > 0 {
                let discard = self.part.skip.min(bytes.len() as u64) as usize;
                self.part.skip -= discard as u64;
                bytes = bytes.slice(discard..);
            }
            if bytes.is_empty() {
                continue;
            }
            let take = (bytes.len() as u64).min(self.part.stop - self.cursor);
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
    if let Some(file) = video.cache.get() {
        return Ok(builder.body(cached_body(file.clone(), start, end)).unwrap());
    }
    let mut closed = video.closed.clone();
    let part = tokio::select! {
        _ = closed.changed() => return Err(StatusCode::GONE),
        result = fetch_part(&video, start, end) => result?,
    };
    let reader = Reader {
        video,
        part,
        cursor: start,
        end,
        retries: 0,
    };
    let chunks = stream::try_unfold((reader, closed), |(mut reader, mut closed)| async move {
        let bytes = tokio::select! {
            biased;
            _ = closed.changed() => return Err(io::Error::other("preview closed")),
            part = reader.next() => part?,
        };
        Ok::<_, io::Error>(bytes.map(|data| (data, (reader, closed))))
    });
    Ok(builder.body(Body::from_stream(chunks)).unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::download::Metadata;
    use axum::body::Bytes;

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
        let mut q = Queue {
            next: 0,
            reserved: BTreeSet::new(),
        };
        let order = [0, 7, 5, 5, 7, 0, u64::MAX, 4].map(|n| q.take(n, 8));
        assert_eq!(order, [0, 7, 5, 1, 2, 3, 4, 6]);
    }

    #[tokio::test]
    async fn partial_cache_waits_for_missing_bytes_and_wakes_on_close() {
        use futures_util::StreamExt;
        use std::io::Write;
        let (path, mut file) = cache_file();
        file.write_all(b"abcdWXYZ").unwrap();
        let (tx, ends) = watch::channel(HashMap::from([(0, 2)]));
        let (close, closed) = watch::channel(());
        let cache = VideoCache {
            file: Arc::new(std::sync::Mutex::new(file)),
            ends,
            closed,
            priority: Arc::new(AtomicU64::new(u64::MAX)),
            span: 4,
        };
        let mut body = cached_body(cache.clone(), 0, 7).into_data_stream();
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
        assert_eq!(cache.priority.load(Ordering::Relaxed), 1);
        drop(close);
        assert!(body.next().await.unwrap().is_err());
        drop(body);
        drop(cache);
        std::fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn cache_serves_cross_boundary_seek_without_redownloading() {
        let mut mock = mockito::Server::new_async().await;
        let size = WINDOW + 4;
        let head = mock
            .mock("GET", "/video")
            .match_header("range", format!("bytes=0-{}", WINDOW - 1).as_str())
            .with_status(206)
            .with_header("content-range", &format!("bytes 0-{}/{size}", WINDOW - 1))
            .with_body(vec![b'x'; WINDOW as usize])
            .expect(1)
            .create_async()
            .await;
        let tail = mock
            .mock("GET", "/video")
            .match_header("range", format!("bytes={WINDOW}-{}", size - 1).as_str())
            .with_status(206)
            .with_header(
                "content-range",
                &format!("bytes {WINDOW}-{}/{size}", size - 1),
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
            .header("range", format!("bytes={}-", WINDOW - 2))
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
