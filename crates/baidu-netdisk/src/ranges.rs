//! Bounded, ordered downloads for immutable files. No unverified bytes leave a failed wave.
use reqwest::{
    blocking::RequestBuilder,
    header::{ACCEPT_ENCODING, CONTENT_RANGE, ETAG, IF_RANGE, RANGE},
};
use std::io::{self, Read, Write};

const PART: u64 = 1024 * 1024;
const LANES: u64 = 4;

fn read_part(
    mut req: RequestBuilder,
    first: u64,
    last: u64,
    size: u64,
    etag: Option<&str>,
) -> Option<Vec<u8>> {
    if let Some(tag) = etag {
        req = req.header(IF_RANGE, tag);
    }
    let response = req
        .header(RANGE, format!("bytes={first}-{last}"))
        .header(ACCEPT_ENCODING, "identity")
        .send()
        .ok()?;
    let expected = format!("bytes {first}-{last}/{size}");
    if response.status() != 206 || response.headers().get(CONTENT_RANGE)?.to_str().ok()? != expected
    {
        return None;
    }
    if let Some(tag) = etag
        && response.headers().get(ETAG)?.to_str().ok()? != tag
    {
        return None;
    }
    let count = last - first + 1;
    let mut buf = Vec::with_capacity(count as usize);
    response.take(count + 1).read_to_end(&mut buf).ok()?;
    (buf.len() as u64 == count).then_some(buf)
}

/// Returns false before writing if ranges are unsupported. Without a strong ETag
/// callers must verify the final digest before publishing the staged file.
pub fn parallel_download(
    request: impl Fn() -> RequestBuilder + Sync,
    size: u64,
    etag: Option<&str>,
    out: &mut impl Write,
    mut written: impl FnMut(&[u8]),
) -> io::Result<bool> {
    if size < 2 {
        return Ok(false);
    }
    let part = size.div_ceil(LANES).min(PART);
    let mut start = 0;
    while start < size {
        let mut jobs = Vec::new();
        for _ in 0..LANES {
            if start >= size {
                break;
            }
            let next = start.saturating_add(part).min(size);
            jobs.push((start, next - 1));
            start = next;
        }
        let initial = jobs[0].0 == 0;
        let parts = std::thread::scope(|scope| {
            let handles: Vec<_> = jobs
                .into_iter()
                .map(|(a, b)| {
                    let req = request();
                    scope.spawn(move || read_part(req, a, b, size, etag))
                })
                .collect();
            handles
                .into_iter()
                .map(|h| h.join().ok().flatten())
                .collect::<Option<Vec<_>>>()
        });
        let Some(parts) = parts else {
            if initial {
                return Ok(false);
            }
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid download range",
            ));
        };
        for bytes in parts {
            out.write_all(&bytes)?;
            written(&bytes);
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn orders_ranges_and_rejects_ignored_requests() {
        let mut server = mockito::Server::new();
        let mut mocks = Vec::new();
        for (i, body) in ["ab", "cd", "ef", "g"].iter().enumerate() {
            let range = format!("{}-{}", 2 * i, (2 * i + 1).min(6));
            mocks.push(
                server
                    .mock("GET", "/file")
                    .match_header("range", format!("bytes={range}").as_str())
                    .with_status(206)
                    .with_header("content-range", format!("bytes {range}/7").as_str())
                    .with_header("etag", "\"v1\"")
                    .with_body(*body)
                    .create(),
            );
        }
        let ignored = server
            .mock("GET", "/ignored")
            .with_body("abcdefg")
            .expect(4)
            .create();
        let client = reqwest::blocking::Client::new();
        let mut output = Vec::new();
        let url = server.url();
        assert!(
            parallel_download(
                || client.get(format!("{url}/file")),
                7,
                Some("\"v1\""),
                &mut output,
                |_| {}
            )
            .unwrap()
        );
        assert_eq!(output, b"abcdefg");
        for mock in mocks {
            mock.assert();
        }
        output.clear();
        assert!(
            !parallel_download(
                || client.get(format!("{url}/ignored")),
                7,
                None,
                &mut output,
                |_| {}
            )
            .unwrap()
        );
        assert!(output.is_empty());
        ignored.assert();
    }
}
