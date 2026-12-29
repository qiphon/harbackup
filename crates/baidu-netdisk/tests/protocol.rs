use baidu_netdisk::{BaiduClient, Error, OAuthApp};
use mockito::{Matcher, Server};
use std::io::Cursor;
use url::Url;

const REDIRECT: &str = "https://example.test/callback";
const PATH: &str = "/apps/AutoBackup/测试.jpg";
const TOKEN: &str = "access+token";

fn client(server: &Server) -> BaiduClient {
    let base = Url::parse(&server.url()).unwrap();
    BaiduClient::with_endpoints(base.clone(), base.clone(), base).unwrap()
}

fn app() -> OAuthApp {
    OAuthApp::new("app+key", "client&secret", REDIRECT)
}

fn form(fields: &[(&str, &str)]) -> Matcher {
    Matcher::Exact(
        url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs(fields.iter().copied())
            .finish(),
    )
}

fn callback(state: &str) -> Url {
    Url::parse(&format!("{REDIRECT}?code=one%2Btwo&state={state}")).unwrap()
}

#[test]
fn authorization_url_encodes_parameters_without_secret() {
    let server = Server::new();
    let url = client(&server)
        .authorization_url(&app(), "state & nonce")
        .unwrap();
    let query: std::collections::HashMap<_, _> = url.query_pairs().collect();
    assert_eq!(url.path(), "/oauth/2.0/authorize");
    assert_eq!(query["response_type"], "code");
    assert_eq!(query["client_id"], "app+key");
    assert_eq!(query["redirect_uri"], REDIRECT);
    assert_eq!(query["scope"], "basic,netdisk");
    assert_eq!(query["state"], "state & nonce");
    assert!(!query.contains_key("client_secret"));
}

#[test]
fn exchanges_callback_and_refreshes_rotated_token() {
    let mut server = Server::new();
    let exchange = server
        .mock("GET", "/oauth/2.0/token")
        .match_query(form(&[
            ("grant_type", "authorization_code"),
            ("client_id", "app+key"),
            ("client_secret", "client&secret"),
            ("code", "one+two"),
            ("redirect_uri", REDIRECT),
        ]))
        .with_body(r#"{"access_token":"access1","refresh_token":"refresh/one","expires_in":3600}"#)
        .create();
    let refresh = server
        .mock("GET", "/oauth/2.0/token")
        .match_query(form(&[
            ("grant_type", "refresh_token"),
            ("client_id", "app+key"),
            ("client_secret", "client&secret"),
            ("refresh_token", "refresh/one"),
        ]))
        .with_body(r#"{"access_token":"access2","refresh_token":"refresh2","expires_in":7200}"#)
        .create();
    let client = client(&server);
    let tokens = client
        .exchange_callback(&app(), "valid", &callback("valid"))
        .unwrap();
    assert_eq!(tokens.access_token, "access1");
    assert_eq!(tokens.expires_in, 3600);
    let refreshed = client.refresh(&app(), &tokens.refresh_token).unwrap();
    assert_eq!(refreshed.access_token, "access2");
    assert_eq!(refreshed.refresh_token, "refresh2");
    assert!(!format!("{refreshed:?}").contains("refresh2"));
    exchange.assert();
    refresh.assert();
}

#[test]
fn rejects_wrong_state_and_unregistered_callback_before_network() {
    let mut server = Server::new();
    let network = server.mock("GET", "/oauth/2.0/token").expect(0).create();
    let client = client(&server);
    assert!(matches!(
        client.exchange_callback(&app(), "valid", &callback("wrong")),
        Err(Error::InvalidCallback)
    ));
    let other = Url::parse("https://evil.test/callback?state=valid&code=one").unwrap();
    assert!(matches!(
        client.exchange_callback(&app(), "valid", &other),
        Err(Error::InvalidCallback)
    ));
    let duplicate = Url::parse(&format!("{REDIRECT}?state=valid&code=one&code=two")).unwrap();
    assert!(matches!(
        client.exchange_callback(&app(), "valid", &duplicate),
        Err(Error::InvalidCallback)
    ));
    network.assert();
}

#[test]
fn oauth_error_keeps_secrets_out_of_errors() {
    let mut server = Server::new();
    server
        .mock("GET", "/oauth/2.0/token")
        .match_query(Matcher::Any)
        .with_status(400)
        .with_body(r#"{"error":"invalid_grant","error_description":"client&secret"}"#)
        .create();
    let error = client(&server).refresh(&app(), "sensitive").unwrap_err();
    assert!(matches!(error, Error::OAuth("invalid_grant")));
    assert!(!format!("{error:?}").contains("sensitive"));
}

fn upload_query(method: &str) -> Matcher {
    form(&[("method", method), ("access_token", TOKEN)])
}

fn precreate(server: &mut Server, response: &str) -> mockito::Mock {
    let checksums = r#"["900150983cd24fb0d6963f7d28e17f72","4ed9407630eb1000c0f6b63842defa7d","b2f5ff47436671b6e533d8dc3614845d"]"#;
    server
        .mock("POST", "/rest/2.0/xpan/file")
        .match_query(upload_query("precreate"))
        .match_body(form(&[
            ("path", PATH),
            ("size", "7"),
            ("isdir", "0"),
            ("autoinit", "1"),
            ("rtype", "0"),
            ("block_list", checksums),
        ]))
        .with_body(response)
        .create()
}

fn part(server: &mut Server, index: &str, bytes: &str, response: &str) -> mockito::Mock {
    server
        .mock("POST", "/rest/2.0/pcs/superfile2")
        .match_query(form(&[
            ("method", "upload"),
            ("access_token", TOKEN),
            ("type", "tmpfile"),
            ("path", PATH),
            ("uploadid", "session+1"),
            ("partseq", index),
        ]))
        .match_header(
            "content-type",
            Matcher::Regex("^multipart/form-data; boundary=".into()),
        )
        .match_body(Matcher::Regex(format!(
            "(?s)name=\"file\".*\r\n\r\n{bytes}\r\n--"
        )))
        .with_body(response)
        .create()
}

#[test]
fn uploads_only_requested_parts_then_creates_with_full_checksum_list() {
    let mut server = Server::new();
    let precreate = precreate(
        &mut server,
        r#"{"errno":0,"return_type":1,"uploadid":"session+1","block_list":[0,2]}"#,
    );
    let first = part(
        &mut server,
        "0",
        "abc",
        r#"{"md5":"900150983cd24fb0d6963f7d28e17f72"}"#,
    );
    let last = part(
        &mut server,
        "2",
        "g",
        r#"{"md5":"b2f5ff47436671b6e533d8dc3614845d"}"#,
    );
    let create = server.mock("POST", "/rest/2.0/xpan/file")
        .match_query(upload_query("create"))
        .match_body(form(&[
            ("path", PATH), ("size", "7"), ("isdir", "0"), ("rtype", "0"), ("uploadid", "session+1"),
            ("block_list", r#"["900150983cd24fb0d6963f7d28e17f72","4ed9407630eb1000c0f6b63842defa7d","b2f5ff47436671b6e533d8dc3614845d"]"#),
        ]))
        .with_body(format!(r#"{{"errno":0,"fs_id":42,"path":"{PATH}","size":7}}"#))
        .create();
    let file = client(&server)
        .upload(TOKEN, PATH, &mut Cursor::new(b"abcdefg"), 3)
        .unwrap();
    assert_eq!((file.fs_id, file.path.as_str(), file.size), (42, PATH, 7));
    for request in [precreate, first, last, create] {
        request.assert();
    }
}

#[test]
fn invalid_part_index_stops_before_upload_or_finalize() {
    let mut server = Server::new();
    let prepared = precreate(
        &mut server,
        r#"{"errno":0,"return_type":1,"uploadid":"session+1","block_list":[3]}"#,
    );
    let upload = server
        .mock("POST", "/rest/2.0/pcs/superfile2")
        .match_query(Matcher::Any)
        .expect(0)
        .create();
    let create = server
        .mock("POST", "/rest/2.0/xpan/file")
        .match_query(upload_query("create"))
        .expect(0)
        .create();
    assert!(matches!(
        client(&server).upload(TOKEN, PATH, &mut Cursor::new(b"abcdefg"), 3),
        Err(Error::Protocol(_))
    ));
    for request in [prepared, upload, create] {
        request.assert();
    }
}

#[test]
fn part_error_or_checksum_mismatch_never_finalizes() {
    for response in [r#"{"error_code":31024}"#, r#"{"md5":"wrong"}"#] {
        let mut server = Server::new();
        let prepared = precreate(
            &mut server,
            r#"{"errno":0,"return_type":1,"uploadid":"session+1","block_list":[0]}"#,
        );
        let sent = part(&mut server, "0", "abc", response);
        let create = server
            .mock("POST", "/rest/2.0/xpan/file")
            .match_query(upload_query("create"))
            .expect(0)
            .create();
        let result = client(&server).upload(TOKEN, PATH, &mut Cursor::new(b"abcdefg"), 3);
        assert!(matches!(
            result,
            Err(Error::Api { code: 31024, .. } | Error::Protocol(_))
        ));
        for request in [prepared, sent, create] {
            request.assert();
        }
    }
}

#[test]
fn instant_upload_requires_confirmation_of_target_file() {
    for (response, confirmed) in [
        (
            format!(r#"{{"errno":0,"return_type":2,"fs_id":42,"path":"{PATH}","size":7}}"#),
            true,
        ),
        (r#"{"errno":0,"return_type":2}"#.into(), false),
    ] {
        let mut server = Server::new();
        let prepared = precreate(&mut server, &response);
        let result = client(&server).upload(TOKEN, PATH, &mut Cursor::new(b"abcdefg"), 3);
        if confirmed {
            assert_eq!(result.unwrap().fs_id, 42);
        } else {
            assert!(matches!(result, Err(Error::Protocol(_))));
        }
        prepared.assert();
    }
}

#[test]
fn rejects_unsafe_path_and_empty_input_before_network() {
    let mut server = Server::new();
    let network = server
        .mock("POST", "/rest/2.0/xpan/file")
        .match_query(Matcher::Any)
        .expect(0)
        .create();
    let client = client(&server);
    assert!(matches!(
        client.upload(TOKEN, "/apps/AutoBackup/../x", &mut Cursor::new(b"x"), 3),
        Err(Error::InvalidInput(_))
    ));
    assert!(matches!(
        client.upload(TOKEN, PATH, &mut Cursor::new(b""), 3),
        Err(Error::InvalidInput(_))
    ));
    network.assert();
}

#[test]
fn resumes_after_restart_using_server_missing_parts() {
    use baidu_netdisk::UploadCheckpoint;
    let mut server = Server::new();
    let prepared = precreate(
        &mut server,
        r#"{"errno":0,"uploadid":"session+1","block_list":[0,2]}"#,
    );
    let first = part(
        &mut server,
        "0",
        "abc",
        r#"{"md5":"900150983cd24fb0d6963f7d28e17f72"}"#,
    );
    let fault = part(&mut server, "2", "g", r#"{"error_code":31024}"#);
    let mut saved = Vec::new();
    let result = client(&server).upload_resumable(
        TOKEN,
        PATH,
        &mut Cursor::new(b"abcdefg"),
        3,
        None,
        |state| {
            saved = serde_json::to_vec(state).unwrap();
            Ok(())
        },
    );
    assert!(result.is_err());
    assert!(!saved.is_empty());
    for request in [prepared, first, fault] {
        request.assert();
    }
    server.reset();

    let checkpoint: UploadCheckpoint = serde_json::from_slice(&saved).unwrap();
    let resumed = server
        .mock("POST", "/rest/2.0/xpan/file")
        .match_query(upload_query("precreate"))
        .match_body(Matcher::Regex("uploadid=session%2B1".into()))
        .with_body(r#"{"errno":0,"uploadid":"session+1","block_list":[2]}"#)
        .create();
    let last = part(
        &mut server,
        "2",
        "g",
        r#"{"md5":"b2f5ff47436671b6e533d8dc3614845d"}"#,
    );
    let finalized = server
        .mock("POST", "/rest/2.0/xpan/file")
        .match_query(upload_query("create"))
        .with_body(format!(
            r#"{{"errno":0,"fs_id":42,"path":"{PATH}","size":7}}"#
        ))
        .create();
    let file = client(&server)
        .upload_resumable(
            TOKEN,
            PATH,
            &mut Cursor::new(b"abcdefg"),
            3,
            Some(&checkpoint),
            |_| Ok(()),
        )
        .unwrap();
    assert_eq!(file.fs_id, 42);
    for request in [resumed, last, finalized] {
        request.assert();
    }
    // Even an unchanged size cannot make a changed original safe to resume.
    let result = client(&server).upload_resumable(
        TOKEN,
        PATH,
        &mut Cursor::new(b"abcDefg"),
        3,
        Some(&checkpoint),
        |_| Ok(()),
    );
    assert!(matches!(result, Err(Error::InvalidInput(_))));
}

#[test]
fn confirms_remote_file_when_create_response_was_lost() {
    let mut server = Server::new();
    let prepared = precreate(
        &mut server,
        r#"{"errno":0,"uploadid":"session+1","block_list":[]}"#,
    );
    let lost = server
        .mock("POST", "/rest/2.0/xpan/file")
        .match_query(upload_query("create"))
        .with_status(504)
        .create();
    let mut checkpoint = None;
    let result = client(&server).upload_resumable(
        TOKEN,
        PATH,
        &mut Cursor::new(b"abcdefg"),
        3,
        None,
        |state| {
            checkpoint = Some(state.clone());
            Ok(())
        },
    );
    assert!(matches!(result, Err(Error::Http(504))));
    prepared.assert();
    lost.assert();
    server.reset();

    let list = server.mock("GET", "/rest/2.0/xpan/file")
        .match_query(form(&[("method", "list"), ("access_token", TOKEN), ("dir", "/apps/AutoBackup"), ("start", "0"), ("limit", "100")]))
        .with_body(format!(r#"{{"errno":0,"list":[{{"fs_id":42,"path":"{PATH}","size":7,"isdir":0,"md5":"7ac66c0f148de9519b8bd264312c4d64"}}]}}"#))
        .create();
    let duplicate = server
        .mock("POST", "/rest/2.0/xpan/file")
        .match_query(Matcher::Any)
        .expect(0)
        .create();
    let file = client(&server)
        .upload_resumable(
            TOKEN,
            PATH,
            &mut Cursor::new(b"abcdefg"),
            3,
            checkpoint.as_ref(),
            |_| Ok(()),
        )
        .unwrap();
    assert_eq!(file.fs_id, 42);
    list.assert();
    duplicate.assert();
}

#[test]
fn cannot_send_parts_if_checkpoint_write_fails() {
    let mut server = Server::new();
    let prepared = precreate(
        &mut server,
        r#"{"errno":0,"uploadid":"session+1","block_list":[0]}"#,
    );
    let network = server
        .mock("POST", "/rest/2.0/pcs/superfile2")
        .match_query(Matcher::Any)
        .expect(0)
        .create();
    let result = client(&server).upload_resumable(
        TOKEN,
        PATH,
        &mut Cursor::new(b"abcdefg"),
        3,
        None,
        |_| Err(std::io::Error::other("disk unavailable")),
    );
    assert!(matches!(result, Err(Error::CheckpointIo(_))));
    prepared.assert();
    network.assert();
}

#[test]
fn expired_session_uses_new_server_session() {
    let mut server = Server::new();
    let prepared = precreate(
        &mut server,
        r#"{"errno":0,"uploadid":"session+1","block_list":[0]}"#,
    );
    let mut checkpoint = None;
    let _ = client(&server).upload_resumable(
        TOKEN,
        PATH,
        &mut Cursor::new(b"abcdefg"),
        3,
        None,
        |state| {
            checkpoint = Some(state.clone());
            Err(std::io::Error::other("test interruption"))
        },
    );
    prepared.assert();
    server.reset();

    let expired = server
        .mock("POST", "/rest/2.0/xpan/file")
        .match_query(upload_query("precreate"))
        .match_body(Matcher::Regex("uploadid=session%2B1".into()))
        .with_body(r#"{"errno":2,"errmsg":"uploadid expired"}"#)
        .create();
    let restarted = precreate(
        &mut server,
        r#"{"errno":0,"uploadid":"replacement","block_list":[]}"#,
    );
    let finalized = server
        .mock("POST", "/rest/2.0/xpan/file")
        .match_query(upload_query("create"))
        .match_body(Matcher::Regex("uploadid=replacement".into()))
        .with_body(format!(
            r#"{{"errno":0,"fs_id":42,"path":"{PATH}","size":7}}"#
        ))
        .create();
    let file = client(&server)
        .upload_resumable(
            TOKEN,
            PATH,
            &mut Cursor::new(b"abcdefg"),
            3,
            checkpoint.as_ref(),
            |_| Ok(()),
        )
        .unwrap();
    assert_eq!(file.fs_id, 42);
    for request in [expired, restarted, finalized] {
        request.assert();
    }
}

#[test]
fn directory_oauth_uses_baidu_loopback_endpoints() {
    let mut server = Server::new();
    let app = OAuthApp::directory("app+key", "client&secret");
    let redirect = baidu_netdisk::loopback::redirect_uri();
    assert_eq!(redirect, "http://127.0.0.1:8787/oauth/callback");
    let token = server
        .mock("GET", "/xpan/oauth/get")
        .match_query(form(&[
            ("method", "token"),
            ("client_id", "app+key"),
            ("client_secret", "client&secret"),
            ("code", "one+two"),
            ("redirect_uri", &redirect),
            ("state", "fresh"),
        ]))
        .with_body(r#"{"errno":0,"data":{"access_token":"directory-access","expires_in":3600}}"#)
        .create();
    let client = client(&server);
    let url = client.authorization_url(&app, "fresh").unwrap();
    assert_eq!(url.path(), "/union/oauth/authorize");
    let params: std::collections::HashMap<_, _> = url.query_pairs().collect();
    assert_eq!(params["authorization_type"], "directory");
    assert_eq!(params["redirect_uri"], redirect);
    assert!(!params.contains_key("client_secret"));
    let callback = Url::parse(&format!("{redirect}?code=one%2Btwo&state=fresh")).unwrap();
    assert_eq!(
        client
            .exchange_callback(&app, "fresh", &callback)
            .unwrap()
            .access_token,
        "directory-access"
    );
    token.assert();
}

#[test]
fn device_auth_can_wait_for_approval_without_a_local_callback() {
    let mut server = Server::new();
    let request = server
        .mock("GET", "/oauth/2.0/device/code")
        .match_query(form(&[
            ("response_type", "device_code"),
            ("client_id", "app+key"),
            ("scope", "basic,netdisk"),
        ]))
        .with_body(r#"{"device_code":"opaque","user_code":"ABCD","expires_in":300,"interval":5}"#)
        .create();
    let client = client(&server);
    let code = client.start_device_auth(&app()).unwrap();
    assert_eq!(code.user_code, "ABCD");
    request.assert();
    let token_query = || {
        form(&[
            ("grant_type", "device_token"),
            ("client_id", "app+key"),
            ("client_secret", "client&secret"),
            ("code", "opaque"),
        ])
    };
    let pending = server
        .mock("GET", "/oauth/2.0/token")
        .match_query(token_query())
        .with_status(400)
        .with_body(r#"{"error":"authorization_pending"}"#)
        .create();
    assert!(matches!(
        client.poll_device_auth(&app(), &code),
        Err(Error::OAuth("authorization_pending"))
    ));
    pending.assert();
    server.reset();
    let success = server
        .mock("GET", "/oauth/2.0/token")
        .match_query(token_query())
        .with_body(r#"{"access_token":"access","refresh_token":"refresh","expires_in":3600}"#)
        .create();
    assert_eq!(
        client.poll_device_auth(&app(), &code).unwrap().access_token,
        "access"
    );
    success.assert();
}

#[test]
fn lists_backup_files_without_accepting_subdirectories_or_sibling_apps() {
    let mut server = Server::new();
    let list = server
        .mock("GET", "/rest/2.0/xpan/file")
        .match_query(form(&[
            ("method", "list"),
            ("access_token", TOKEN),
            ("dir", "/apps/AutoBackup"),
            ("start", "100"),
            ("limit", "100"),
            ("order", "time"),
            ("desc", "1"),
        ]))
        .with_body(
            r#"{"errno":0,"list":[
            {"fs_id":9007199254740993,"size":14,"path":"/apps/AutoBackup/config.json","isdir":0},
            {"fs_id":2,"size":0,"path":"/apps/AutoBackup/photos","isdir":1},
            {"fs_id":3,"size":4,"path":"/apps/AutoBackup/photos/file.jpg","isdir":0},
            {"fs_id":4,"size":4,"path":"/apps/AutoBackup2/file.jpg","isdir":0}
        ]}"#,
        )
        .create();
    let (files, has_more) = client(&server)
        .list_file_backups(TOKEN, "/apps/AutoBackup", 100)
        .unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].fs_id, 9_007_199_254_740_993);
    assert!(!has_more);
    list.assert();
}

#[test]
fn download_checks_file_metadata_before_requesting_the_link() {
    let mut server = Server::new();
    let metadata = server
        .mock("GET", "/rest/2.0/xpan/multimedia")
        .match_query(form(&[
            ("method", "filemetas"),
            ("access_token", TOKEN),
            ("fsids", "[10]"),
            ("dlink", "1"),
        ]))
        .with_body(
            r#"{"errno":0,"list":[
            {"fs_id":10,"size":32,"path":"/apps/Other/file","dlink":"https://d.pcs.baidu.com/file"}
        ]}"#,
        )
        .create();
    let mut output = Vec::new();
    assert!(matches!(
        client(&server).download_file_backup(TOKEN, "/apps/AutoBackup", 10, &mut output),
        Err(Error::Protocol("backup file metadata"))
    ));
    assert!(output.is_empty());
    metadata.assert();
}

#[test]
fn four_parts_must_be_in_flight_before_any_can_finish() {
    use axum::{Router, extract::Query, routing::post};
    use std::{collections::HashMap, sync::Arc, time::Duration};
    use tokio::{net::TcpListener, sync::Barrier, time::timeout};

    let mut server = Server::new();
    let prepared = server
        .mock("POST", "/rest/2.0/xpan/file")
        .match_query(upload_query("precreate"))
        .with_body(r#"{"errno":0,"uploadid":"session+1","block_list":[3,1,0,2,4]}"#)
        .create();
    let created = server
        .mock("POST", "/rest/2.0/xpan/file")
        .match_query(upload_query("create"))
        .with_body(format!(
            r#"{{"errno":0,"fs_id":7,"path":"{PATH}","size":5}}"#
        ))
        .create();
    let base = Url::parse(&server.url()).unwrap();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let result = runtime.block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upload = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let barrier = Arc::new(Barrier::new(4));
        let app = Router::new().route(
            "/rest/2.0/pcs/superfile2",
            post(
                move |Query(query): Query<HashMap<String, String>>, body: String| {
                    let barrier = barrier.clone();
                    async move {
                        let index = query["partseq"].parse::<usize>().unwrap();
                        let part = &"abcde"[index..index + 1];
                        assert_eq!(query["uploadid"], "session+1");
                        assert!(body.contains(&format!("\r\n\r\n{part}\r\n--")));
                        if index < 4
                            && timeout(Duration::from_secs(5), barrier.wait())
                                .await
                                .is_err()
                        {
                            return r#"{"error_code":999}"#.to_owned();
                        }
                        format!(r#"{{"md5":"{:x}"}}"#, md5::compute(part))
                    }
                },
            ),
        );
        let service = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let result = tokio::task::spawn_blocking(move || {
            BaiduClient::with_endpoints(base.clone(), base, upload)
                .unwrap()
                .upload(TOKEN, PATH, &mut Cursor::new(b"abcde"), 1)
        })
        .await
        .unwrap();
        service.abort();
        result
    });
    assert_eq!(result.unwrap().fs_id, 7);
    prepared.assert();
    created.assert();
}

#[test]
fn parallel_checksum_failure_keeps_upload_resumable_and_never_merges() {
    let mut server = Server::new();
    let prepared = precreate(
        &mut server,
        r#"{"errno":0,"uploadid":"session+1","block_list":[0,2]}"#,
    );
    let bad = part(&mut server, "0", "abc", r#"{"md5":"wrong"}"#);
    let good = part(
        &mut server,
        "2",
        "g",
        r#"{"md5":"b2f5ff47436671b6e533d8dc3614845d"}"#,
    );
    let create = server
        .mock("POST", "/rest/2.0/xpan/file")
        .match_query(upload_query("create"))
        .expect(0)
        .create();
    let mut checkpoints = Vec::new();
    let result = client(&server).upload_resumable(
        TOKEN,
        PATH,
        &mut Cursor::new(b"abcdefg"),
        3,
        None,
        |state| {
            checkpoints.push(serde_json::to_value(state).unwrap());
            Ok(())
        },
    );
    assert!(matches!(
        result,
        Err(Error::Protocol("uploaded part checksum"))
    ));
    assert_eq!(checkpoints.len(), 1);
    assert_eq!(checkpoints[0]["finalizing"], false);
    for mock in [prepared, bad, good, create] {
        mock.assert();
    }
}

#[test]
fn drive_root_keeps_folders_and_original_names() {
    let mut server = Server::new();
    let list = server
        .mock("GET", "/rest/2.0/xpan/file")
        .match_query(form(&[
            ("method", "list"),
            ("access_token", TOKEN),
            ("dir", "/"),
            ("start", "0"),
            ("limit", "100"),
            ("order", "time"),
            ("desc", "1"),
        ]))
        .with_body(
            r#"{"errno":0,"list":[
            {"fs_id":9007199254740993,"size":0,"path":"/旅行","isdir":1},
            {"fs_id":2,"size":12,"path":"/普通.mp4","isdir":0},
            {"fs_id":3,"size":1,"path":"/旅行/a","isdir":0},
            {"fs_id":4,"size":0,"path":"/..","isdir":1}
        ]}"#,
        )
        .create();
    let (items, more) = client(&server).list_drive(TOKEN, "/", 0).unwrap();
    assert!(!more);
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].id, "9007199254740993");
    assert!(items[0].folder);
    assert_eq!(items[1].name, "普通.mp4");
    list.assert();
    for bad in ["", "rel", "/a/", "/a/../b", "//b"] {
        assert!(client(&server).list_drive(TOKEN, bad, 0).is_err());
    }
}

#[test]
fn acknowledged_progress_can_cancel_before_commit_and_preserve_checkpoint() {
    let mut server = Server::new();
    let prepared = precreate(
        &mut server,
        r#"{"errno":0,"uploadid":"session+1","block_list":[0,2]}"#,
    );
    let first = part(
        &mut server,
        "0",
        "abc",
        r#"{"md5":"900150983cd24fb0d6963f7d28e17f72"}"#,
    );
    let last = part(
        &mut server,
        "2",
        "g",
        r#"{"md5":"b2f5ff47436671b6e533d8dc3614845d"}"#,
    );
    let create = server
        .mock("POST", "/rest/2.0/xpan/file")
        .match_query(upload_query("create"))
        .expect(0)
        .create();
    let mut saved = None;
    let mut sent = 0;
    let result = client(&server).upload_observed(
        TOKEN,
        PATH,
        &mut Cursor::new(b"abcdefg"),
        3,
        None,
        |state| {
            saved = Some(serde_json::to_string(state).unwrap());
            Ok(())
        },
        |bytes| {
            sent += bytes;
            if sent > 0 {
                return Err(std::io::Error::other("stop"));
            }
            Ok(())
        },
    );
    assert!(matches!(result, Err(Error::InputIo(_))));
    assert_eq!(sent, 4);
    let checkpoint = saved.unwrap();
    assert!(!checkpoint.contains(TOKEN));
    assert!(checkpoint.contains("session+1"));
    for request in [prepared, first, last, create] {
        request.assert();
    }
}

fn directory_list(server: &mut Server, dir: &str, probe: bool, body: &str) -> mockito::Mock {
    let mut params = vec![
        ("method", "list"),
        ("access_token", TOKEN),
        ("dir", dir),
        ("start", "0"),
        ("limit", if probe { "1" } else { "100" }),
    ];
    if !probe {
        params.extend([("order", "time"), ("desc", "1")]);
    }
    server
        .mock("GET", "/rest/2.0/xpan/file")
        .match_query(form(&params))
        .with_body(body)
        .create()
}

fn mkdir(server: &mut Server, dir: &str, body: &str) -> mockito::Mock {
    server
        .mock("POST", "/rest/2.0/xpan/file")
        .match_query(upload_query("create"))
        .match_body(form(&[
            ("path", dir),
            ("size", "0"),
            ("isdir", "1"),
            ("rtype", "0"),
            ("block_list", "[]"),
        ]))
        .with_body(body)
        .create()
}

const MISSING: &str = r#"{"errno":-9}"#;
const EMPTY_DIR: &str = r#"{"errno":0,"list":[]}"#;

#[test]
fn manual_and_album_batches_create_missing_parents_and_relist_before_dedup() {
    let mut server = Server::new();
    let app = "/apps/autobackup";
    let parent = "/apps/autobackup/aaa";
    let destination = "/apps/autobackup/aaa/家庭 照片";
    let requests = [
        directory_list(&mut server, destination, false, MISSING),
        directory_list(&mut server, parent, true, MISSING),
        directory_list(&mut server, app, true, EMPTY_DIR),
        mkdir(
            &mut server,
            parent,
            r#"{"errno":0,"isdir":1,"path":"/apps/autobackup/aaa"}"#,
        ),
        mkdir(&mut server, destination, r#"{"errno":-8}"#),
        directory_list(&mut server, destination, true, EMPTY_DIR),
        directory_list(
            &mut server,
            destination,
            false,
            r#"{"errno":0,"list":[
            {"fs_id":7,"path":"/apps/autobackup/aaa/家庭 照片/a.jpg","isdir":0,"size":99},
            {"fs_id":8,"path":"/apps/autobackup/aaa/家庭 照片2/b.jpg","isdir":0,"size":4}
        ]}"#,
        ),
    ];
    let (files, more) = client(&server)
        .list_for_upload(TOKEN, destination, 0)
        .unwrap();
    assert!(!more);
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].fs_id, 7);
    for request in requests {
        request.assert();
    }
}

#[test]
fn upload_recovers_a_missing_app_and_child_without_renaming_the_file() {
    let mut server = Server::new();
    let path = "/apps/autobackup/aaa/autobackup-config-test.json";
    let precreate = |server: &mut Server, body: &str| {
        server
            .mock("POST", "/rest/2.0/xpan/file")
            .match_query(upload_query("precreate"))
            .match_body(Matcher::UrlEncoded("path".into(), path.into()))
            .with_body(body)
            .create()
    };
    let requests = [
        precreate(&mut server, r#"{"error_code":31066}"#),
        directory_list(&mut server, "/apps/autobackup", true, MISSING),
        mkdir(
            &mut server,
            "/apps/autobackup",
            r#"{"errno":0,"isdir":1,"path":"/apps/autobackup"}"#,
        ),
        mkdir(
            &mut server,
            "/apps/autobackup/aaa",
            r#"{"errno":0,"isdir":1,"path":"/apps/autobackup/aaa"}"#,
        ),
        precreate(
            &mut server,
            &format!(r#"{{"errno":0,"return_type":2,"fs_id":6,"size":2,"path":"{path}"}}"#),
        ),
    ];
    let result = client(&server)
        .upload(TOKEN, path, &mut Cursor::new(b"{}"), 4)
        .unwrap();
    assert_eq!(result.path, path);
    for request in requests {
        request.assert();
    }
}

#[test]
fn existing_backups_browsing_and_denied_listings_never_create_directories() {
    let mut server = Server::new();
    let no_writes = server
        .mock("POST", "/rest/2.0/xpan/file")
        .match_query(Matcher::Any)
        .expect(0)
        .create();
    let dir = "/apps/autobackup/aaa";
    let client = client(&server);
    let browse = directory_list(&mut server, dir, false, MISSING);
    assert!(matches!(
        client.list_file_backups(TOKEN, dir, 0),
        Err(Error::Api { code: -9, .. })
    ));
    let available = directory_list(&mut server, dir, false, EMPTY_DIR);
    assert!(client.list_for_upload(TOKEN, dir, 0).unwrap().0.is_empty());
    let denied = directory_list(&mut server, dir, false, r#"{"errno":-6}"#);
    assert!(matches!(
        client.list_for_upload(TOKEN, dir, 0),
        Err(Error::Api { code: -6, .. })
    ));
    for request in [browse, available, denied, no_writes] {
        request.assert();
    }
}

#[test]
fn a_conflicting_file_or_renamed_directory_stops_the_batch() {
    for response in [
        r#"{"errno":0,"isdir":0,"path":"/apps/autobackup/aaa"}"#,
        r#"{"errno":0,"isdir":1,"path":"/apps/autobackup/aaa(1)"}"#,
        r#"{"errno":-8}"#,
    ] {
        let mut server = Server::new();
        let dir = "/apps/autobackup/aaa";
        let absent = directory_list(&mut server, dir, false, MISSING);
        let parent = directory_list(&mut server, "/apps/autobackup", true, EMPTY_DIR);
        let create = mkdir(&mut server, dir, response);
        let conflict = directory_list(&mut server, dir, true, MISSING);
        assert!(matches!(
            client(&server).list_for_upload(TOKEN, dir, 0),
            Err(Error::Protocol(_) | Error::Api { code: -8, .. })
        ));
        for request in [absent, parent, create] {
            request.assert();
        }
        if response.contains("-8") {
            conflict.assert();
        }
    }
}

#[test]
fn config_prepares_the_exact_folder_and_reuses_it_on_subsequent_saves() {
    let mut server = Server::new();
    let client = client(&server);
    let dir = "/apps/autobackup/aaa";
    let requests = [
        directory_list(&mut server, dir, true, MISSING),
        directory_list(&mut server, "/apps/autobackup", true, EMPTY_DIR),
        mkdir(
            &mut server,
            dir,
            r#"{"errno":0,"isdir":1,"path":"/apps/autobackup/aaa"}"#,
        ),
        directory_list(&mut server, dir, true, EMPTY_DIR),
    ];
    for _ in 0..2 {
        client
            .ensure_backup_directory(TOKEN, "autobackup/aaa")
            .unwrap();
    }
    for request in requests {
        request.assert();
    }
}
