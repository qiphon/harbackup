//! Exercise RTSP over loopback only. The SPS, PPS and IDR are an original
//! 64x48 solid colour frame encoded with x264 (baseline profile).
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
};

#[tokio::test]
async fn rtsp_tcp_produces_a_self_contained_avc_keyframe() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = Url::parse(&format!("rtsp://{}/live", listener.local_addr().unwrap())).unwrap();
    let camera = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut socket = BufReader::new(socket);
        let sdp = concat!(
            "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=Fixture\r\nt=0 0\r\na=control:*\r\n",
            "m=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\n",
            "a=fmtp:96 packetization-mode=1;sprop-parameter-sets=Z0LACtkEewEQAAADABAAAAMBSPEiZIA=,aMuDyyA=\r\n",
            "a=control:trackID=1\r\n"
        );
        for (method, headers, body) in [
            ("DESCRIBE", "Content-Type: application/sdp\r\n", sdp),
            (
                "SETUP",
                "Session: abc\r\nTransport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n",
                "",
            ),
            (
                "PLAY",
                "Session: abc\r\nRTP-Info: url=trackID=1;seq=1;rtptime=9000\r\n",
                "",
            ),
        ] {
            let mut request = String::new();
            while !request.ends_with("\r\n\r\n") {
                assert_ne!(socket.read_line(&mut request).await.unwrap(), 0);
            }
            assert!(request.starts_with(method));
            let cseq = request
                .lines()
                .find(|s| s.to_ascii_lowercase().starts_with("cseq:"))
                .unwrap();
            let reply = format!(
                "RTSP/1.0 200 OK\r\n{cseq}\r\n{headers}Content-Length: {}\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(reply.as_bytes()).await.unwrap();
        }
        let idr = STANDARD
            .decode("ZYiEBLxGKAAJ4ccAARMo4AAnrycnJ111111114A=")
            .unwrap();
        let mut rtp = vec![
            b'$',
            0,
            0,
            12 + idr.len() as u8,
            0x80,
            0xe0,
            0,
            1,
            0,
            0,
            0x23,
            0x28,
            0,
            0,
            0,
            1,
        ];
        rtp.extend(idr);
        socket.write_all(&rtp).await.unwrap();
    });
    let packet = timeout(Duration::from_secs(4), async {
        let mut stream = connect(url, None).await.unwrap();
        next_frame(&mut stream, true).await.unwrap()
    })
    .await
    .unwrap();
    camera.await.unwrap();
    let offset = 9 + packet[0] as usize;
    assert_eq!(
        std::str::from_utf8(&packet[9..offset])
            .unwrap()
            .to_ascii_lowercase(),
        "avc1.42c00a"
    );
    for kind in [0x67, 0x68, 0x65] {
        assert!(packet[offset..].windows(4).any(|n| n == [0, 0, 1, kind]));
    }
}

#[tokio::test]
async fn onvif_authenticates_but_does_not_follow_a_different_media_host() {
    use tokio::io::AsyncReadExt;
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let device = Url::parse(&format!(
        "http://{}/onvif/device_service",
        listener.local_addr().unwrap()
    ))
    .unwrap();
    let camera = tokio::spawn(async move {
        for challenge in [true, false] {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(socket);
            let mut request = String::new();
            while !request.ends_with("\r\n\r\n") {
                assert_ne!(socket.read_line(&mut request).await.unwrap(), 0);
            }
            let headers = request.to_ascii_lowercase();
            let size: usize = headers
                .lines()
                .find_map(|s| s.strip_prefix("content-length: "))
                .unwrap()
                .parse()
                .unwrap();
            let mut body = vec![0; size];
            socket.read_exact(&mut body).await.unwrap();
            let body = String::from_utf8(body).unwrap();
            assert!(body.contains("GetCapabilities"));
            assert!(body.contains("PasswordDigest"));
            assert!(!body.contains("viewer-secret"));
            assert!(!headers.contains("viewer-secret"));
            if challenge {
                socket.write_all(b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Digest realm=\"fixture\", nonce=\"nonce\", qop=\"auth\"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n").await.unwrap();
            } else {
                assert!(headers.contains("authorization: digest "));
                let caps = "<Capabilities><Media><XAddr>http://192.168.8.2/onvif/media</XAddr></Media></Capabilities>";
                let reply = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{caps}",
                    caps.len()
                );
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
        }
    });
    let creds = Credentials {
        username: "viewer".into(),
        password: "viewer-secret".into(),
    };
    let result = timeout(
        Duration::from_secs(4),
        onvif::resolve(device, Ipv4Addr::LOCALHOST, Some(&creds)),
    )
    .await
    .unwrap();
    assert_eq!(result.unwrap_err(), ADDRESS);
    camera.await.unwrap();
}
