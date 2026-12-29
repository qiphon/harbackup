//! Run the actual client and Axum listeners on separate Linux loopback addresses.
//! No physical network or credentials are needed. Tokio's current-thread runtime
//! keeps the address exception scoped to this fixture, including spawned servers.
use super::*;
use sharing::Device;
use std::cell::Cell;

thread_local! { pub(super) static FIXTURE: Cell<bool> = const { Cell::new(false) }; }

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        assert!(!lan_ip(Ipv4Addr::new(127, 77, 2, 2)));
        FIXTURE.set(true);
        Self(std::env::temp_dir().join(Uuid::new_v4().simple().to_string()))
    }
    async fn device(&self, id: u8) -> (Session, Device) {
        let ip = Ipv4Addr::new(127, 77, id, id);
        let name = format!("设备{id}");
        let session = Session::share(self.0.join(&name), ip, name.clone())
            .await
            .unwrap();
        let port = invite_url(&session.url).unwrap().port().unwrap();
        (session, Device { name, ip, port })
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        FIXTURE.set(false);
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn two_interfaces_pair_exchange_data_revoke_and_repair() {
    let fixture = Fixture::new();
    let (left, a) = fixture.device(2).await;
    let (right, b) = fixture.device(3).await;
    let sender = left.sharing.as_ref().unwrap();
    let receiver = right.sharing.as_ref().unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    for side in [sender, receiver] {
        let tx = tx.clone();
        side.on_pair(move |peer| { tx.send(peer.name.clone()).unwrap(); });
    }
    let pin = receiver.pin().await;
    assert!(
        sender
            .connect(a.clone(), pin.clone())
            .await
            .unwrap_err()
            .contains("另一台")
    );
    let mut same_ip = a;
    same_ip.port = if same_ip.port == 51541 { 51542 } else { 51541 };
    assert!(
        sender
            .connect(same_ip, pin.clone())
            .await
            .unwrap_err()
            .contains("IP 相同")
    );
    let mut wrong = pin.clone();
    wrong.replace_range(..1, if pin.starts_with('a') { "b" } else { "a" });
    assert!(
        sender
            .connect(b.clone(), wrong)
            .await
            .unwrap_err()
            .contains("配对码错误")
    );
    assert!(receiver.connections().await.is_empty());
    assert!(rx.try_recv().is_err());
    sender.connect(b.clone(), pin.to_uppercase()).await.unwrap();
    let mut names = [rx.try_recv().unwrap(),rx.try_recv().unwrap()];
    names.sort();
    assert_eq!(names, ["设备2", "设备3"]);
    assert_ne!(pin, receiver.pin().await);
    assert!(sender.connect(b.clone(), pin).await.is_err());
    let send = sender.connections().await.pop().unwrap().link;
    let back = receiver.connections().await.pop().unwrap().link;
    sender.send_message(&send,"你好".into()).await.unwrap();
    receiver.send_message(&back,"收到".into()).await.unwrap();
    assert!(sender.messages(&send).await[1].timestamp > 0);
    assert_eq!(sender.messages(&send).await[1].text,"收到");
    assert!(sender.messages(&send).await.iter().all(|message| message.sent_id.is_none()));
    assert!(!receiver.messages(&back).await[0].mine);
    assert!(sender.messages("other").await.is_empty());
    assert!(sender.send_message(&send," ".into()).await.is_err());
    assert_eq!(
        sender.screen_key(&send).await.unwrap(),
        receiver.screen_key(&back).await.unwrap()
    );
    sender
        .send_clipboard(&send, "从手机发送".into())
        .await
        .unwrap();
    receiver
        .send_clipboard(&back, "Mac 回复".into())
        .await
        .unwrap();
    assert_eq!(
        sender.received_clipboard().await.as_deref(),
        Some("Mac 回复")
    );
    assert_eq!(
        receiver.received_clipboard().await.as_deref(),
        Some("从手机发送")
    );
    let http = sender.client().unwrap();
    let res = http
        .put(format!("{send}/files/sample.txt"))
        .body("hello")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);
    assert_eq!(history(&fixture.0.join(&b.name)).await.unwrap()[0].bytes, 5);
    receiver.publish_screen(back.clone(), vec![7, 8, 9]).await;
    let frame = http.get(format!("{send}/screen")).send().await.unwrap();
    assert_eq!(frame.status(), 200);
    assert_eq!(frame.bytes().await.unwrap().as_ref(), &[7, 8, 9]);
    let (title, local) = sender.watch_connection(&send).await.unwrap();
    let (_, remote) = receiver.watch_connection(&back).await.unwrap();
    assert_eq!(title, b.name);
    assert!(!local.has_changed().unwrap());
    sender.disconnect(&send).await.unwrap();
    assert!(local.has_changed().is_err());
    assert!(remote.has_changed().is_err());
    assert!(sender.watch_connection(&send).await.is_none());
    assert!(receiver.connections().await.is_empty());
    assert_eq!(
        http.get(format!("{send}/session"))
            .send()
            .await
            .unwrap()
            .status(),
        410
    );
    sender.connect(b, receiver.pin().await).await.unwrap();
    assert_ne!(sender.connections().await[0].link, send);
}

#[tokio::test]
async fn three_devices_keep_independent_sessions_and_handle_stopped_listener() {
    let fixture = Fixture::new();
    let (first, _) = fixture.device(2).await;
    let (second, b) = fixture.device(3).await;
    let (third, c) = fixture.device(4).await;
    let hub = first.sharing.as_ref().unwrap();
    hub.connect(b, second.sharing.as_ref().unwrap().pin().await)
        .await
        .unwrap();
    hub.connect(c.clone(), third.sharing.as_ref().unwrap().pin().await)
        .await
        .unwrap();
    let peers = hub.connections().await;
    assert_eq!(peers.len(), 2);
    let target = peers.iter().find(|p| p.name == c.name).unwrap();
    hub.send_message(&target.link, "私信".into()).await.unwrap();
    let unrelated = peers.iter().find(|p| p.name != c.name).unwrap();
    assert!(hub.messages(&unrelated.link).await.is_empty());
    third
        .sharing
        .as_ref()
        .unwrap()
        .disconnect(&third.sharing.as_ref().unwrap().connections().await[0].link)
        .await
        .unwrap();
    assert!(
        hub.send_clipboard(&target.link, "stale".into())
            .await
            .is_err()
    );
    assert_eq!(hub.connections().await.len(), 1);
    assert!(hub.messages(&target.link).await.is_empty());
    assert!(hub.send_message(&target.link,"断开".into()).await.is_err());
    drop(third);
    tokio::task::yield_now().await;
    assert!(hub.connect(c, "abcdef123456".into()).await.is_err());
    let other = hub.connections().await[0].link.clone();
    hub.send_clipboard(&other, "在线".into()).await.unwrap();
    assert_eq!(
        second
            .sharing
            .as_ref()
            .unwrap()
            .received_clipboard()
            .await
            .as_deref(),
        Some("在线")
    );
}

// TwinDesk shared/test/inputlane-kvm.js: every click and keystroke must see
// preceding movement exactly once. Here we exercise the real paired HTTP path.
#[tokio::test]
async fn input_requires_independent_consent_and_preserves_order() {
    use crate::input::InputEvent::*;
    let fixture = Fixture::new();
    let (left, _) = fixture.device(2).await;
    let (right, target) = fixture.device(3).await;
    let (third, _) = fixture.device(4).await;
    let sender = left.sharing.as_ref().unwrap();
    let receiver = right.sharing.as_ref().unwrap();
    let other = third.sharing.as_ref().unwrap();
    sender
        .connect(target.clone(), receiver.pin().await)
        .await
        .unwrap();
    let link = &sender.connections().await[0].link;
    let back = &receiver.connections().await[0].link;
    assert!(sender.send_input(link, &[Reset]).await.is_err());
    let mut inbox = receiver.allow_remote_input(back).await.unwrap();
    other
        .connect(target.clone(), receiver.pin().await)
        .await
        .unwrap();
    assert!(
        other
            .send_input(&other.connections().await[0].link, &[Reset])
            .await
            .is_err()
    );
    assert!(
        !other
            .client()
            .unwrap()
            .get(format!("{link}/input"))
            .send()
            .await
            .unwrap()
            .status()
            .is_success()
    );
    assert!(receiver.send_input(back, &[Reset]).await.is_err());
    let first = vec![
        Move { dx: 20, dy: 0 },
        Button {
            button: 0,
            down: true,
        },
        Move { dx: 20, dy: 10 },
    ];
    let last = vec![
        Button {
            button: 0,
            down: false,
        },
        Move { dx: -5, dy: 0 },
        Key {
            code: "KeyA".into(),
            down: true,
            mods: None,
            swap: false,
        },
        Reset,
    ];
    timeout(Duration::from_secs(3), async {
        tokio::join!(
            async {
                sender.send_input(link, &first).await.unwrap();
                sender.send_input(link, &last).await.unwrap();
            },
            async {
                for batch in [&first, &last] {
                    let delivery = inbox.recv().await.unwrap();
                    assert_eq!(&delivery.events, batch);
                    delivery.finish(true);
                }
            }
        );
    })
    .await
    .unwrap();
    drop(inbox);
    assert!(sender.send_input(link, &[Reset]).await.is_err());
    let mut renewed = receiver.allow_remote_input(back).await.unwrap();
    sender.disconnect(link).await.unwrap();
    assert!(renewed.recv().await.is_none());
    sender.connect(target, receiver.pin().await).await.unwrap();
    assert!(
        sender
            .send_input(&sender.connections().await[0].link, &[Reset])
            .await
            .is_err()
    );
}

#[tokio::test]
async fn input_rejects_replay_on_current_and_replaced_grants() {
    use crate::input::{InputEvent, seal};
    let fixture = Fixture::new();
    let (left, _) = fixture.device(2).await;
    let (right, target) = fixture.device(3).await;
    let sender = left.sharing.as_ref().unwrap();
    let receiver = right.sharing.as_ref().unwrap();
    sender.connect(target, receiver.pin().await).await.unwrap();
    let link = &sender.connections().await[0].link;
    let back = &receiver.connections().await[0].link;
    let mut inbox = receiver.allow_remote_input(back).await.unwrap();
    let http = sender.client().unwrap();
    let url = format!("{link}/input");
    let challenge = http.get(&url).send().await.unwrap().bytes().await.unwrap();
    let packet = seal(
        &sender.screen_key(link).await.unwrap(),
        link,
        challenge.as_ref().try_into().unwrap(),
        &[InputEvent::Reset],
    )
    .unwrap();
    let replay = || http.put(&url).body(packet.clone()).send();
    let (result, ()) = timeout(Duration::from_secs(3), async {
        tokio::join!(replay(), async {
            inbox.recv().await.unwrap().finish(true);
        })
    })
    .await
    .unwrap();
    assert!(result.unwrap().status().is_success());
    assert!(!replay().await.unwrap().status().is_success());
    drop(inbox);
    let mut next = receiver.allow_remote_input(back).await.unwrap();
    assert!(!replay().await.unwrap().status().is_success());
    assert!(next.try_recv().is_err());
    assert_eq!(
        http.put(&url)
            .body(vec![0; 131072])
            .send()
            .await
            .unwrap()
            .status(),
        413
    );
}

#[tokio::test]
async fn web_invitation_exchanges_text_and_files_without_exposing_history() {
    let fixture = Fixture::new();
    let ip = Ipv4Addr::new(127, 77, 2, 2);
    let session = Session::start(fixture.0.clone(), ip).await.unwrap();
    let app = session.web().unwrap();
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let url = &session.url;
    let messages = format!("{url}/messages");
    let page = http.get(url).send().await.unwrap().text().await.unwrap();
    assert!(page.contains("网页分享"));
    assert!(!app.connected().await);
    for kind in ["chat", "clipboard"] {
        app.send(kind, " App 回复\n".into()).await.unwrap();
        let res = http
            .put(&messages)
            .json(&serde_json::json!({"kind":kind,"text":"网页发送"}))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 201);
    }
    let feed = http.get(&messages).send().await.unwrap();
    assert_eq!(feed.headers()["cache-control"], "no-store");
    let feed: Vec<serde_json::Value> = feed.json().await.unwrap();
    assert_eq!(feed.len(), 4);
    assert!(app.connected().await);
    assert_eq!(feed[0]["text"], " App 回复\n");
    assert_eq!(feed[0]["from"], "app");
    assert_eq!(feed[2]["kind"], "clipboard");
    let updates = app.messages(3).await;
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0].text, "网页发送");
    assert_eq!(updates[0].from, "web");
    assert!(app.send("chat", " ".into()).await.is_err());
    assert!(app.send("clipboard", "a".repeat(65537)).await.is_err());
    for body in [
        serde_json::json!({"kind":"file","text":"fake"}),
        serde_json::json!({"kind":"chat","text":"fake","from":"app"}),
    ] {
        assert!(
            http.put(&messages)
                .json(&body)
                .send()
                .await
                .unwrap()
                .status()
                .is_client_error()
        );
    }
    assert_eq!(
        http.put(format!("{url}/files/from-web"))
            .body("abc")
            .send()
            .await
            .unwrap()
            .status(),
        201
    );
    let received = history(&fixture.0).await.unwrap().pop().unwrap();
    let uploads = app.messages(4).await;
    assert_eq!(uploads[0].id, received.id);
    assert_eq!(
        http.get(format!("{url}/downloads/{}", received.id))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert!(app.begin("../test", 4).await.is_err());
    let id = app.begin("旅行 1.txt", 4).await.unwrap();
    let download = format!("{url}/downloads/{id}");
    app.append(&id, 0, b"ab").await.unwrap();
    assert_eq!(http.get(&download).send().await.unwrap().status(), 404);
    assert!(app.append(&id, 0, b"cd").await.is_err());
    app.append(&id, 2, b"cd").await.unwrap();
    let files: Vec<serde_json::Value> = http
        .get(format!("{messages}?after=5"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0]["id"], id);
    assert_eq!(files[0]["bytes"], 4);
    let file = http.get(&download).send().await.unwrap();
    assert!(
        file.headers()["content-disposition"]
            .to_str()
            .unwrap()
            .ends_with("%E6%97%85%E8%A1%8C%201.txt")
    );
    assert_eq!(file.bytes().await.unwrap().as_ref(), b"abcd");
    assert_eq!(history(&fixture.0).await.unwrap().len(), 1);
    let (paired, _) = fixture.device(3).await;
    assert!(paired.web().is_none());
    assert_eq!(
        http.get(format!("{}/messages", paired.url))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        http.get(format!("{url}x/messages"))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    session.stop.send(true).unwrap();
    let next = Session::start(fixture.0.clone(), ip).await.unwrap();
    assert!(next.web().unwrap().messages(0).await.is_empty());
    assert_eq!(
        http.get(format!("{}/downloads/{id}", next.url))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
}

#[tokio::test]
async fn web_files_expire_with_their_message_or_session() {
    let fixture = Fixture::new();
    let session = Session::start(fixture.0.clone(), Ipv4Addr::new(127, 77, 2, 2))
        .await
        .unwrap();
    let app = session.web().unwrap();
    let empty = app.begin("empty", 0).await.unwrap();
    app.append(&empty, 0, &[]).await.unwrap();
    assert_eq!(std::fs::read_dir(&fixture.0).unwrap().count(), 1);
    for _ in 0..100 {
        app.send("chat", "消息".into()).await.unwrap();
    }
    assert_eq!(app.messages(0).await.len(), 100);
    assert_eq!(std::fs::read_dir(&fixture.0).unwrap().count(), 0);
    let id = app.begin("complete", 3).await.unwrap();
    app.append(&id, 0, b"abc").await.unwrap();
    app.begin("unfinished", 12).await.unwrap();
    assert_eq!(std::fs::read_dir(&fixture.0).unwrap().count(), 2);
    drop(app);
    session.stop.send(true).unwrap();
    assert!(session.web().is_none());
    timeout(Duration::from_secs(2), async {
        while std::fs::read_dir(&fixture.0).unwrap().count() != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn sharing_falls_back_when_the_routed_port_is_busy() {
    let fixture = Fixture::new();
    let ip = Ipv4Addr::new(127, 77, 2, 4);
    let occupied = TcpListener::bind((ip, 45873)).await.unwrap();
    let session = Session::share(fixture.0.clone(), ip, "Mac".into())
        .await
        .unwrap();
    assert_ne!(invite_url(&session.url).unwrap().port(), Some(45873));
    drop(occupied);
    let next = Session::share(fixture.0.clone(), ip, "Mac".into())
        .await
        .unwrap();
    assert_eq!(invite_url(&next.url).unwrap().port(), Some(45873));
}

#[tokio::test]
async fn browser_room_requires_code_and_scopes_files_to_this_session() {
    let fixture = Fixture::new();
    let (session, device) = fixture.device(4).await;
    let sharing = session.sharing.as_ref().unwrap();
    let base = format!("http://{}", sharing.browser_address());
    let code = sharing.room.code.clone();
    let http = reqwest::Client::builder().no_proxy()
        .local_address(std::net::IpAddr::V4(Ipv4Addr::new(127, 77, 4, 2)))
        .timeout(Duration::from_secs(5)).build().unwrap();
    let response = http.get(&base).send().await.unwrap();
    let policy = response.headers()[header::CONTENT_SECURITY_POLICY].to_str().unwrap();
    assert!(policy.split(';').any(|rule| rule.trim() == "img-src blob:"));
    let page = response.text().await.unwrap();
    assert!(page.contains("局域网互传") && !page.contains(&code));
    let cast = format!("{base}/room/cast");
    assert_eq!(http.post(&cast).send().await.unwrap().status(), 401);
    let sender = http.post(&cast).header("x-room-code", code.as_str())
        .send().await.unwrap().text().await.unwrap();
    assert!(!sender.contains(&code));
    let ticket = sender.split_once("key='").unwrap().1.split('\'').next().unwrap();
    assert!(valid_id(ticket));
    let frame = |key: &str| http.put(&cast).header("x-cast-key", key).body("/9j/AAAA");
    assert_eq!(frame(&code).send().await.unwrap().status(), 401);
    assert_eq!(frame(ticket).send().await.unwrap().status(), 204);
    assert_eq!(sharing.room.read_cast(false).await.as_deref(), Some("/9j/AAAA"));
    assert!(sharing.room.read_cast(true).await.is_none());
    assert_eq!(frame(ticket).send().await.unwrap().status(), 401);
    let events = format!("{base}/room/events");
    let upload = format!("{base}/room/upload/test.txt");
    let key = "x-room-code";
    assert_eq!(http.get(&events).send().await.unwrap().status(), 401);
    assert_eq!(http.put(&upload).header(key, "wrong").body("bad").send().await.unwrap().status(), 401);
    assert_eq!(http.post(&events).header(key, code.as_str()).header("origin", "http://other.invalid")
        .body("bad").send().await.unwrap().status(), 403);
    assert_eq!(http.post(&events).header(key, code.as_str()).body("hello").send().await.unwrap().status(), 201);
    sharing.room.add("本机".into(), "reply".into(), None).await.unwrap();
    assert_eq!(http.put(&upload).header(key, code.as_str()).body("contents").send().await.unwrap().status(), 201);
    let rows: serde_json::Value = http.get(&events).header(key, code.as_str()).send().await.unwrap().json().await.unwrap();
    assert_eq!(rows[0]["text"], "hello");
    assert_eq!(rows[1]["text"], "reply");
    let id = rows[2]["file"]["id"].as_str().unwrap();
    let download = |base: &str, code: &str| http.post(format!("{base}/room/download/{id}"))
        .header("content-type", "application/x-www-form-urlencoded").body(format!("code={code}"));
    assert_eq!(download(&base, "wrong").send().await.unwrap().status(), 401);
    assert_eq!(download(&base, &code).send().await.unwrap().text().await.unwrap(), "contents");
    let image = http.put(format!("{base}/room/upload/photo.gif"))
        .header(key, code.as_str()).body(tests::GIF).send().await.unwrap();
    assert_eq!(image.status(), 201);
    let room = serde_json::to_value(sharing.room.list().await).unwrap();
    let image_id = room[3]["file"]["id"].as_str().unwrap();
    assert_eq!(image_preview(&fixture.0.join(device.name), image_id).await.unwrap(), tests::GIF);
    drop(session);
    let (next, _) = fixture.device(4).await;
    let active = next.sharing.as_ref().unwrap();
    let next_base = format!("http://{}", active.browser_address());
    assert_eq!(download(&next_base, &code).send().await.unwrap().status(), 401);
    assert_eq!(download(&next_base, &active.room.code).send().await.unwrap().status(), 404);
}

#[tokio::test]
async fn direct_pairing_needs_a_fresh_local_decision() {
    let fixture = Fixture::new();
    let (left, a) = fixture.device(2).await;
    let (right, b) = fixture.device(3).await;
    let sender = left.sharing.as_ref().unwrap();
    let receiver = right.sharing.as_ref().unwrap();
    let mut previous = String::new();
    for accept in [false, true] {
        let decide = async {
            let info = loop {
                if let Some(info) = receiver.invitation().await { break info; }
                tokio::time::sleep(Duration::from_millis(10)).await;
            };
            assert_eq!(info.ip, a.ip);
            assert_eq!(info.name, a.name);
            assert!(receiver.connections().await.is_empty());
            assert!(receiver.answer(&previous, true).await.is_err());
            receiver.answer(&info.id, accept).await.unwrap();
            assert!(receiver.answer(&info.id, true).await.is_err());
            previous = info.id;
        };
        let (result, decision) = tokio::join!(
            sender.connect_with(b.clone(), None),
            tokio::time::timeout(Duration::from_secs(4), decide)
        );
        decision.unwrap();
        assert_eq!(result.is_ok(), accept);
        assert_eq!(sender.connections().await.len(), usize::from(accept));
        assert_eq!(receiver.connections().await.len(), usize::from(accept));
    }
}

#[tokio::test]
async fn app_files_are_atomic_downloadable_only_in_the_current_room_and_temporary() {
    let fixture = Fixture::new();
    let (session, _) = fixture.device(3).await;
    let sharing = session.sharing.as_ref().unwrap();
    let room = &sharing.room;
    let cache = fixture.0.join("outgoing");
    let base = format!("http://{}", sharing.browser_address());
    let http = reqwest::Client::builder().no_proxy()
        .local_address(std::net::IpAddr::V4(Ipv4Addr::new(127, 77, 3, 2)))
        .timeout(Duration::from_secs(5)).build().unwrap();
    let download = |id: &str, code: &str| http.post(format!("{base}/room/download/{id}"))
        .header("origin", &base).header("content-type", "application/x-www-form-urlencoded")
        .body(format!("code={code}"));
    assert!(room.begin_file(&cache, "../bad", 0).await.is_err());
    assert!(room.begin_file(&cache, "big", MAX_BYTES + 1).await.is_err());
    let id = room.begin_file(&cache, "cancel.txt", 1).await.unwrap();
    room.finish_file(&id, true).await.unwrap();
    assert!(room.list().await.is_empty());
    assert_eq!(std::fs::read_dir(&cache).unwrap().count(), 0);
    let id = room.begin_file(&cache, "partial.txt", 3).await.unwrap();
    room.append_file(&id, 0, b"a").await.unwrap();
    assert!(room.finish_file(&id, false).await.is_err());
    assert!(room.list().await.is_empty());

    let id = room.begin_file(&cache, "中文 1.txt", 5).await.unwrap();
    assert!(room.append_file(&id, 1, b"wrong").await.is_err());
    assert!(room.append_file(&id, 0, b"oversized").await.is_err());
    room.append_file(&id, 0, b"he").await.unwrap();
    assert_eq!(download(&id, &room.code).send().await.unwrap().status(), 404);
    room.append_file(&id, 2, b"llo").await.unwrap();
    room.finish_file(&id, false).await.unwrap();
    let events = http.get(format!("{base}/room/events")).header("x-room-code", &room.code)
        .send().await.unwrap().json::<serde_json::Value>().await.unwrap();
    assert_eq!(events[0]["file"]["id"], id);
    assert_eq!(events[0]["file"]["bytes"], 5);
    assert!(events[0].get("local").is_none());
    assert_eq!(download(&id, "wrong").send().await.unwrap().status(), 401);
    for _ in 0..2 {
        let res = download(&id, &room.code).send().await.unwrap();
        assert!(res.headers()["content-disposition"].to_str().unwrap().contains("%20"));
        assert_eq!(res.text().await.unwrap(), "hello");
    }
    let empty = room.begin_file(&cache, "empty", 0).await.unwrap();
    room.finish_file(&empty, false).await.unwrap();
    assert_eq!(download(&empty, &room.code).send().await.unwrap().status(), 200);
    for _ in 0..100 {
        room.add("host".into(), "message".into(), None).await.unwrap();
    }
    assert_eq!(download(&id, &room.code).send().await.unwrap().status(), 404);
    assert_eq!(std::fs::read_dir(&cache).unwrap().count(), 0);
}

#[tokio::test]
async fn paired_upload_streams_to_the_selected_device_and_requires_commit() {
    let fixture = Fixture::new();
    let (left, _) = fixture.device(2).await;
    let (right, other) = fixture.device(3).await;
    let sender = left.sharing.as_ref().unwrap();
    let receiver = right.sharing.as_ref().unwrap();
    let folder = fixture.0.join(&other.name);
    assert!(
        sender
            .start_upload(right.url.clone(), "unpaired", 0)
            .await
            .is_err()
    );
    sender.connect(other, receiver.pin().await).await.unwrap();
    let link = sender.connections().await.pop().unwrap().link;
    assert!(
        sender
            .start_upload(link.clone(), "../file", 1)
            .await
            .is_err()
    );
    assert!(
        sender
            .start_upload(link.clone(), "huge", MAX_BYTES + 1)
            .await
            .is_err()
    );
    let bytes = vec![42; 256 * 1024];
    let size = bytes.len() as u64;
    let id = sender
        .start_upload(link.clone(), "cancel", size + 1)
        .await
        .unwrap();
    assert!(sender.upload_chunk(&id, 1, &bytes).await.is_err());
    assert!(sender.upload_chunk("wrong", 0, &bytes).await.is_err());
    sender.upload_chunk(&id, 0, &bytes).await.unwrap();
    assert!(sender.upload_chunk(&id, size, &[1, 2]).await.is_err());
    sender.upload_chunk(&id, size, &[1]).await.unwrap();
    sender.finish_upload(&id, true).await.unwrap();
    let id = sender
        .start_upload(link.clone(), "partial", size)
        .await
        .unwrap();
    assert!(sender.finish_upload(&id, false).await.is_err());
    let name = "资料 #1+%25.png";
    let id = sender
        .start_upload(link.clone(), name, size * 4)
        .await
        .unwrap();
    for n in 0..4 {
        sender.upload_chunk(&id, n * size, &bytes).await.unwrap();
    }
    sender.finish_upload(&id, false).await.unwrap();
    let records = history(&folder).await.unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].name, name);
    let back = receiver.connections().await.pop().unwrap().link;
    let sent = sender.messages(&link).await;
    let received = receiver.messages(&back).await;
    assert_eq!((sent.len(), received.len()), (1, 1));
    assert!(sent[0].mine && !received[0].mine && sent[0].file_id.is_none());
    assert_eq!(serde_json::to_value(&sent[0]).unwrap()["sent_id"], id);
    assert!(serde_json::to_value(&received[0]).unwrap().get("sent_id").is_none());
    assert_eq!(received[0].text, name);
    assert_eq!(received[0].file_id.as_deref(), Some(records[0].id.as_str()));
    assert_eq!(sent[0].file_bytes, Some(size * 4));
    let (path, _) = received_file(&folder, &records[0].id).await.unwrap();
    assert_eq!(fs::read(path).await.unwrap(), bytes.repeat(4));
    let id = sender.start_upload(link.clone(), "empty", 0).await.unwrap();
    sender.finish_upload(&id, false).await.unwrap();
    assert_eq!(history(&folder).await.unwrap().len(), 2);
    let id = sender
        .start_upload(link.clone(), "revoked", size)
        .await
        .unwrap();
    sender.upload_chunk(&id, 0, &bytes).await.unwrap();
    sender.disconnect(&link).await.unwrap();
    assert!(sender.finish_upload(&id, false).await.is_err());
    assert_eq!(history(&folder).await.unwrap().len(), 2);
}

#[tokio::test]
async fn simultaneous_uploads_have_independent_targets_and_cancellation() {
    let fixture = Fixture::new();
    let (left, _) = fixture.device(2).await;
    let sender = left.sharing.as_ref().unwrap();
    let (one, a) = fixture.device(3).await;
    let (two, b) = fixture.device(4).await;
    sender
        .connect(a.clone(), one.sharing.as_ref().unwrap().pin().await)
        .await
        .unwrap();
    sender
        .connect(b.clone(), two.sharing.as_ref().unwrap().pin().await)
        .await
        .unwrap();
    let peers = sender.connections().await;
    let link = |name: &str| peers.iter().find(|p| p.name == name).unwrap().link.clone();
    let x = sender
        .start_upload(link(&a.name), "photo", 1)
        .await
        .unwrap();
    let y = sender
        .start_upload(link(&b.name), "photo", 1)
        .await
        .unwrap();
    sender.upload_chunk(&x, 0, b"x").await.unwrap();
    sender.upload_chunk(&y, 0, b"y").await.unwrap();
    sender.finish_upload(&x, true).await.unwrap();
    sender.finish_upload(&y, false).await.unwrap();
    assert!(history(&fixture.0.join(a.name)).await.unwrap().is_empty());
    let dir = fixture.0.join(b.name);
    let rows = history(&dir).await.unwrap();
    assert_eq!(rows.len(), 1);
    let (path, _) = received_file(&dir, &rows[0].id).await.unwrap();
    assert_eq!(fs::read(path).await.unwrap(), b"y");
}

async fn approve_auto(
    sender: &Arc<sharing::Sharing>,
    receiver: &Arc<sharing::Sharing>,
    peer: Device,
    enable: bool,
) -> bool {
    let decide = async {
        loop {
            if let Some(invite) = receiver.invitation().await {
                assert!(invite.auto_pair);
                receiver.answer_with(&invite.id, true, enable).await.unwrap();
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    let (result, answer) = tokio::join!(
        sender.connect_preference(peer, None, true),
        timeout(Duration::from_secs(3), decide)
    );
    answer.unwrap();
    result.unwrap()
}

#[tokio::test]
async fn input_preferences_follow_only_the_original_local_pairing() {
    use sharing::trust::{InputPreference, clear_input, forget};
    let fixture = Fixture::new();
    let alice = fixture.0.join("alice.json");
    let bob = fixture.0.join("bob.json");
    let input = InputPreference::Receive { keyboard: true, clipboard: true };
    let previous;
    {
        let (left, _) = fixture.device(2).await;
        let (right, b) = fixture.device(3).await;
        let a = left.sharing.as_ref().unwrap();
        let remote = right.sharing.as_ref().unwrap();
        a.set_trust_file(alice.clone());
        remote.set_trust_file(bob.clone());
        assert!(!approve_auto(a, remote, b.clone(), false).await);
        let temporary = a.connections().await[0].link.clone();
        assert!(a.remember_input(&temporary, Some(input)).await.is_err());
        assert!(approve_auto(a, remote, b, true).await);
        previous = a.connections().await[0].link.clone();
        assert_eq!(a.input_preferences().await.unwrap()[&previous], None);
        a.remember_input(&previous, Some(input)).await.unwrap();
        assert!(remote.input_preferences().await.unwrap().values().all(Option::is_none));
        assert!(!std::fs::read_to_string(&alice).unwrap().contains("http://"));
    }
    let (left, _) = fixture.device(2).await;
    let (right, b) = fixture.device(3).await;
    let a = left.sharing.as_ref().unwrap();
    let remote = right.sharing.as_ref().unwrap();
    a.set_trust_file(alice.clone());
    remote.set_trust_file(bob);
    a.reconnect_saved(&[b.clone()]).await;
    let current = a.connections().await[0].link.clone();
    assert_ne!(current, previous);
    assert_eq!(a.input_preferences().await.unwrap()[&current], Some(input));
    assert!(a.remember_input(&previous, None).await.is_err());
    a.remember_input(&current, None).await.unwrap();
    assert_eq!(a.input_preferences().await.unwrap()[&current], None);
    a.remember_input(&current, Some(InputPreference::Clipboard)).await.unwrap();
    clear_input(&alice).unwrap();
    assert_eq!(a.input_preferences().await.unwrap()[&current], None);
    forget(&alice, &b.name, b.ip).unwrap();
    assert!(a.input_preferences().await.unwrap().is_empty());
    assert!(a.remember_input(&current, Some(input)).await.is_err());
}

#[tokio::test]
async fn automatic_pairing_requires_mutual_consent_and_renews_both_sessions_after_restart() {
    let fixture = Fixture::new();
    let alice = fixture.0.join("alice.json");
    let bob = fixture.0.join("bob.json");
    let old_link;
    let old_key;
    {
        let (left, _) = fixture.device(2).await;
        let (right, b) = fixture.device(3).await;
        let a_side = left.sharing.as_ref().unwrap();
        let b_side = right.sharing.as_ref().unwrap();
        a_side.set_trust_file(alice.clone());
        b_side.set_trust_file(bob.clone());
        // Accepting just this connection must not enroll either device.
        assert!(!approve_auto(a_side, b_side, b.clone(), false).await);
        assert!(!alice.exists() && !bob.exists());
        assert!(approve_auto(a_side, b_side, b.clone(), true).await);
        old_link = a_side.connections().await[0].link.clone();
        old_key = a_side.screen_key(&old_link).await.unwrap();
        for file in [&alice, &bob] {
            let data = std::fs::read_to_string(file).unwrap();
            assert!(!data.contains("http://") && !data.contains(old_link.rsplit('/').next().unwrap()));
            assert_eq!(sharing::trust::enabled(file).unwrap().len(), 1);
        }
    }

    // Both servers restart. Move the receiver to a different address and
    // advertise the previous name. Its name alone must never authorize it.
    let (left, _) = fixture.device(2).await;
    let (right, mut b) = fixture.device(4).await;
    let a_side = left.sharing.as_ref().unwrap();
    let b_side = right.sharing.as_ref().unwrap();
    a_side.set_trust_file(alice.clone());
    b.name = "设备3".into();
    b_side.set_trust_file(fixture.0.join("untrusted.json"));
    a_side.reconnect_saved(&[b.clone()]).await;
    assert!(a_side.connections().await.is_empty());
    assert!(b_side.invitation().await.is_none());
    assert!(b_side.connections().await.is_empty());
    drop(right);

    let (trusted, mut moved) = fixture.device(4).await;
    moved.name = "设备3".into();
    let remote = trusted.sharing.as_ref().unwrap();
    remote.set_trust_file(bob.clone());
    let pin = remote.pin().await;
    a_side.reconnect_saved(&[moved.clone()]).await;
    assert_eq!(remote.pin().await, pin);
    assert!(remote.invitation().await.is_none());
    assert_eq!(remote.connections().await.len(), 1);
    let link = a_side.connections().await[0].link.clone();
    assert_ne!(old_link, link);
    assert_ne!(old_key, a_side.screen_key(&link).await.unwrap());
    assert_eq!(sharing::trust::enabled(&alice).unwrap()[0].ip, moved.ip);
    let back = remote.connections().await[0].link.clone();
    assert_eq!(a_side.screen_key(&link).await.unwrap(), remote.screen_key(&back).await.unwrap());
    a_side.send_message(&link, "自动重连".into()).await.unwrap();
    assert_eq!(remote.messages(&back).await[0].text, "自动重连");
    // A resumed pairing is a fresh session. Input still needs a local grant,
    // and the endpoint must use the new session in both directions.
    let http = a_side.client().unwrap();
    let pointer = || http.post(format!("{link}/pointer"));
    assert_eq!(pointer().send().await.unwrap().status(), 403);
    let mut inbox = remote.allow_pointer(back.clone()).await;
    let keyboard = || http.post(format!("{link}/keyboard"));
    assert_eq!(keyboard().send().await.unwrap().status(), 403);
    assert_eq!(remote.keyboard_request().await.as_ref(), Some(&back));
    let challenge = pointer().send().await.unwrap().error_for_status().unwrap().text().await.unwrap();
    assert!(Uuid::parse_str(&challenge).is_ok());
    let next = pointer().body("motion").send().await.unwrap().error_for_status().unwrap().text().await.unwrap();
    assert_ne!(challenge, next);
    // Local approval must not invalidate an active mouse drag or elevate queued mouse data.
    assert!(remote.upgrade_pointer(&back).await);
    assert_eq!(remote.keyboard_request().await, None);
    let motion = inbox.try_recv().unwrap();
    assert_eq!(motion.challenge, challenge);
    assert_eq!(&motion.body[..], b"motion");
    assert!(!motion.keyboard);
    let latest = pointer().body("release").send().await.unwrap().error_for_status().unwrap().text().await.unwrap();
    let release = inbox.try_recv().unwrap();
    assert_eq!(release.challenge, next);
    assert!(!release.keyboard);
    assert_eq!(keyboard().send().await.unwrap().text().await.unwrap(), latest);
    keyboard().body("key").send().await.unwrap().error_for_status().unwrap();
    let key = inbox.try_recv().unwrap();
    assert_eq!(key.challenge, latest);
    assert!(key.keyboard);
    drop(inbox);
    assert_eq!(pointer().send().await.unwrap().status(), 403);
    a_side.reconnect_saved(&[]).await;
    assert_eq!(a_side.connections().await[0].link, link);
    remote.disconnect(&back).await.unwrap();
    a_side.reconnect_saved(&[moved]).await;
    assert!(a_side.connections().await.is_empty());
    assert!(remote.connections().await.is_empty());
}

#[tokio::test]
async fn revoking_either_local_grant_blocks_future_automatic_pairing() {
    let fixture = Fixture::new();
    let alice = fixture.0.join("a.json");
    let bob = fixture.0.join("b.json");
    {
        let (left, _) = fixture.device(2).await;
        let (right, b) = fixture.device(3).await;
        let sender = left.sharing.as_ref().unwrap();
        let receiver = right.sharing.as_ref().unwrap();
        sender.set_trust_file(alice.clone());
        receiver.set_trust_file(bob.clone());
        assert!(approve_auto(sender, receiver, b, true).await);
    }
    let (left, a) = fixture.device(2).await;
    let (right, b) = fixture.device(3).await;
    let sender = left.sharing.as_ref().unwrap();
    let receiver = right.sharing.as_ref().unwrap();
    sender.set_trust_file(alice.clone());
    receiver.set_trust_file(bob.clone());
    sharing::trust::forget(&bob, &a.name, a.ip).unwrap();
    sender.reconnect_saved(&[b.clone()]).await;
    assert!(receiver.connections().await.is_empty());
    assert!(receiver.invitation().await.is_none());
    sharing::trust::forget(&alice, &b.name, b.ip).unwrap();
    assert!(sharing::trust::enabled(&alice).unwrap().is_empty());
    // Both peers still support the original PIN flow.
    sender.connect(b, receiver.pin().await).await.unwrap();
    assert!(sharing::trust::enabled(&alice).unwrap().is_empty());
    assert!(sharing::trust::enabled(&bob).unwrap().is_empty());
}

#[tokio::test]
async fn a_slow_peer_does_not_block_another_trusted_device() {
    let fixture = Fixture::new();
    let store = |id: u8| fixture.0.join(format!("device-{id}.json"));
    {
        let (left, _) = fixture.device(2).await;
        let initiator = left.sharing.as_ref().unwrap();
        initiator.set_trust_file(store(2));
        for id in [3, 4] {
            let (session, endpoint) = fixture.device(id).await;
            let remote = session.sharing.as_ref().unwrap();
            remote.set_trust_file(store(id));
            assert!(approve_auto(initiator, remote, endpoint, true).await);
        }
    }
    let (left, _) = fixture.device(2).await;
    let (right, online) = fixture.device(3).await;
    let sender = left.sharing.as_ref().unwrap();
    let receiver = right.sharing.as_ref().unwrap();
    sender.set_trust_file(store(2));
    receiver.set_trust_file(store(3));
    // This listener accepts TCP but never answers. It is the most recent peer.
    let slow = TcpListener::bind(("127.77.4.4", 0)).await.unwrap();
    let stalled = Device { name:"设备4".into(), ip:Ipv4Addr::new(127,77,4,4), port:slow.local_addr().unwrap().port() };
    let candidates = [stalled, online];
    let connect = sender.reconnect_saved(&candidates);
    tokio::pin!(connect);
    tokio::select! {
        _ = &mut connect => panic!("slow connection unexpectedly finished"),
        result = timeout(Duration::from_secs(2), async {
            while sender.connections().await.is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }) => result.unwrap(),
    }
    assert_eq!(sender.connections().await[0].name, "设备3");
    assert!(receiver.invitation().await.is_none());
    assert_eq!(receiver.connections().await.len(), 1);
}

#[tokio::test]
async fn transfer_notification_tracks_only_its_session_and_observes_stop() {
    let fixture = Fixture::new();
    let (left, _) = fixture.device(2).await;
    let (right, device) = fixture.device(3).await;
    let sender = left.sharing.as_ref().unwrap();
    let receiver = right.sharing.as_ref().unwrap();
    sender.connect(device, receiver.pin().await).await.unwrap();
    let link = sender.connections().await.pop().unwrap().link;
    let mut closed = left.shutdown_signal();
    let id = sender.start_upload(link, "sample.bin", 96).await.unwrap();
    sender.upload_chunk(&id, 0, &[1; 96]).await.unwrap();
    sender.finish_upload(&id, false).await.unwrap();
    assert_eq!(left.traffic.load(std::sync::atomic::Ordering::Relaxed), 96);
    assert_eq!(right.traffic.load(std::sync::atomic::Ordering::Relaxed), 96);
    drop(left);
    assert!(*closed.wait_for(|value| *value).await.unwrap());
    assert!(right.active());
}

#[tokio::test]
async fn library_is_read_only_scoped_to_one_pair_and_revoked_on_disconnect() {
    use sharing::library::Kind::{Files, Photos};
    let fixture = Fixture::new();
    let (a, _) = fixture.device(2).await;
    let (b, b_device) = fixture.device(3).await;
    let (c, _) = fixture.device(4).await;
    let owner = b.sharing.as_ref().unwrap();
    let viewer = a.sharing.as_ref().unwrap();
    let other = c.sharing.as_ref().unwrap();
    viewer
        .connect(b_device.clone(), owner.pin().await)
        .await
        .unwrap();
    let to_owner = viewer.connections().await[0].link.clone();
    let to_viewer = owner.connections().await[0].link.clone();
    other
        .connect(b_device.clone(), owner.pin().await)
        .await
        .unwrap();
    let from_other = other.connections().await[0].link.clone();
    let initial = viewer
        .remote_library(&to_owner, None)
        .await
        .unwrap()
        .unwrap();
    assert!(initial.files.is_none() && initial.photos.is_none());
    assert!(
        owner
            .library_begin(&to_viewer, Photos, &fixture.0, "x.jpg", 3)
            .await
            .is_err()
    );
    owner.library_set(&to_viewer, Photos, true).await.unwrap();
    owner.library_set(&to_viewer, Files, true).await.unwrap();
    assert!(
        owner
            .library_begin(&to_viewer, Photos, &fixture.0, "note.txt", 4)
            .await
            .is_err()
    );
    assert!(
        owner
            .library_begin(&to_viewer, Files, &fixture.0, "../secret", 4)
            .await
            .is_err()
    );
    let photo = owner
        .library_begin(&to_viewer, Photos, &fixture.0, "照片.jpg", 3)
        .await
        .unwrap();
    owner.library_append(&photo, 0, b"pic").await.unwrap();
    let before = viewer
        .remote_library(&to_owner, None)
        .await
        .unwrap()
        .unwrap();
    assert!(before.photos.unwrap().is_empty());
    owner.library_finish(&photo, false).await.unwrap();
    let file = owner
        .library_begin(&to_viewer, Files, &fixture.0, "note.txt", 4)
        .await
        .unwrap();
    owner.library_append(&file, 0, b"note").await.unwrap();
    owner.library_finish(&file, false).await.unwrap();
    let list = viewer
        .remote_library(&to_owner, Some(before.revision))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(list.photos.unwrap()[0].name, "照片.jpg");
    assert_eq!(list.files.unwrap()[0].bytes, 4);
    assert!(
        viewer
            .remote_library(&to_owner, Some(list.revision))
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        viewer.library_preview(&to_owner, &photo).await.unwrap(),
        b"pic"
    );
    assert_eq!(
        viewer.library_preview(&to_owner, &file).await.unwrap(),
        b"note"
    );
    assert!(
        other
            .remote_library(&from_other, None)
            .await
            .unwrap()
            .unwrap()
            .photos
            .is_none()
    );
    assert!(other.library_preview(&from_other, &photo).await.is_err());
    assert!(owner.room.list().await.is_empty());
    assert!(history(&fixture.0.join("设备2")).await.unwrap().is_empty());
    let cached = viewer
        .library_save(&to_owner, &file, &fixture.0.join("saved"))
        .await
        .unwrap();
    assert_eq!(cached.name, "note.txt");
    let (path, _) = received_file(&fixture.0.join("saved"), &cached.id)
        .await
        .unwrap();
    assert_eq!(fs::read(path).await.unwrap(), b"note");
    owner.library_set(&to_viewer, Photos, false).await.unwrap();
    assert!(viewer.library_preview(&to_owner, &photo).await.is_err());
    assert_eq!(
        viewer.library_preview(&to_owner, &file).await.unwrap(),
        b"note"
    );
    owner.library_remove(&to_viewer, &file).await.unwrap();
    assert!(viewer.library_preview(&to_owner, &file).await.is_err());
    let pending = owner
        .library_begin(&to_viewer, Files, &fixture.0, "unfinished", 1)
        .await
        .unwrap();
    owner.library_set(&to_viewer, Files, false).await.unwrap();
    owner.library_set(&to_viewer, Files, true).await.unwrap();
    assert!(owner.library_finish(&pending, false).await.is_err());
    owner.disconnect(&to_viewer).await.unwrap();
    assert!(viewer.remote_library(&to_owner, None).await.is_err());
    viewer.connect(b_device, owner.pin().await).await.unwrap();
    let fresh = viewer.connections().await[0].link.clone();
    assert!(
        viewer
            .remote_library(&fresh, None)
            .await
            .unwrap()
            .unwrap()
            .files
            .is_none()
    );
}

#[tokio::test]
async fn library_checks_pairing_and_never_publishes_an_incomplete_file() {
    use sharing::library::Kind::Files;
    let fixture = Fixture::new();
    let (a, _) = fixture.device(2).await;
    let (b, target) = fixture.device(3).await;
    let owner = b.sharing.as_ref().unwrap();
    let viewer = a.sharing.as_ref().unwrap();
    viewer.connect(target, owner.pin().await).await.unwrap();
    let to_owner = viewer.connections().await[0].link.clone();
    let to_viewer = owner.connections().await[0].link.clone();
    owner.library_set(&to_viewer, Files, true).await.unwrap();
    let data = vec![17u8; 1024 * 1024];
    let id = owner
        .library_begin(
            &to_viewer,
            Files,
            &fixture.0,
            "a.bin",
            data.len() as u64 + 1,
        )
        .await
        .unwrap();
    assert!(owner.library_append(&id, 1, &data).await.is_err());
    owner.library_append(&id, 0, &data).await.unwrap();
    assert!(owner.library_finish(&id, false).await.is_err());
    assert!(viewer.library_preview(&to_owner, &id).await.is_err());
    owner
        .library_append(&id, data.len() as u64, &[42])
        .await
        .unwrap();
    owner.library_finish(&id, false).await.unwrap();
    let bytes = viewer.library_preview(&to_owner, &id).await.unwrap();
    assert_eq!(&bytes[..data.len()], data);
    assert_eq!(bytes.last(), Some(&42));

    // A room link or an unauthenticated request must not disclose names or bytes.
    for url in [&b.url, &to_owner] {
        let response = viewer
            .client()
            .unwrap()
            .post(format!("{url}/library"))
            .body(r#"{"List":null}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(!response.text().await.unwrap().contains("a.bin"));
    }
    let second = owner
        .library_begin(&to_viewer, Files, &fixture.0, "a.bin", 0)
        .await
        .unwrap();
    owner.library_finish(&second, true).await.unwrap();
    assert!(viewer.library_preview(&to_owner, &second).await.is_err());
    owner.library_set(&to_viewer, Files, false).await.unwrap();
    assert!(
        viewer
            .library_save(&to_owner, &id, &fixture.0.join("saved"))
            .await
            .is_err()
    );
    assert!(!fixture.0.join("saved").exists());
}
