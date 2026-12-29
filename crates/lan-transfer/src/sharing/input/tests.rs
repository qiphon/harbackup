// TwinDesk windows/test/kvm-input.test.js: a bad movement must not poison
// the next handoff. AutoBackup rejects a bad batch before executing any part.
use super::*;
use InputEvent::*;

#[test]
fn bounds_apply_to_the_whole_batch_and_keepalives_are_valid() {
    assert!(validate(&[]).is_ok());
    assert!(
        validate(&[
            Move { dx: -8192, dy: 0 },
            Point { x: 65535, y: 0 },
            Button {
                button: 4,
                down: false
            },
            Scroll { dx: 100, dy: -100 },
            Key {
                code: "KeyA".into(),
                down: true,
                mods: Some(15),
                swap: true
            },
            Action {
                name: "recents".into()
            },
            Text {
                text: "中文🙂".into()
            },
            Reset
        ])
        .is_ok()
    );
    for name in [
        "spaceLeft",
        "spaceRight",
        "overview",
        "appWindows",
        "desktop",
        "launcher",
    ] {
        assert!(validate(&[Action { name: name.into() }]).is_ok());
    }
    for invalid in [
        Move {
            dx: i32::MIN,
            dy: 0,
        },
        Scroll { dx: 0, dy: 101 },
        Button {
            button: 5,
            down: true,
        },
        Key {
            code: "KeyC".into(),
            down: true,
            mods: Some(16),
            swap: false,
        },
        Key {
            code: "".into(),
            down: false,
            mods: None,
            swap: false,
        },
        Text {
            text: "中".repeat(342),
        },
        Text {
            text: "a\0b".into(),
        },
        Action {
            name: "unknown".into(),
        },
    ] {
        assert!(validate(&[Reset, invalid]).is_err());
    }
    assert!(validate(&vec![Reset; 65]).is_err());
    for bad in [
        r#"{"type":"point","x":65536,"y":0}"#,
        r#"{"type":"move","dx":null,"dy":1}"#,
        r#"{"type":"other"}"#,
    ] {
        assert!(serde_json::from_str::<InputEvent>(bad).is_err());
    }
}

#[test]
fn wire_format_matches_controller_and_does_not_expose_input() {
    let events = vec![
        Key {
            code: "ShiftRight".into(),
            down: true,
            mods: None,
            swap: false,
        },
        Text {
            text: "private-text".into(),
        },
    ];
    assert_eq!(
        events[0],
        serde_json::from_str(r#"{"type":"key","code":"ShiftRight","down":true}"#).unwrap()
    );
    let packet = seal(&[7; 32], "link-a", &[3; 16], &events).unwrap();
    assert!(!packet.windows(12).any(|w| w == b"private-text"));
    assert_eq!(open(&[7; 32], "link-a", &[3; 16], &packet).unwrap(), events);
    assert!(open(&[7; 32], "link-b", &[3; 16], &packet).is_err());
    assert!(open(&[7; 32], "link-a", &[4; 16], &packet).is_err());
    assert!(open(&[8; 32], "link-a", &[3; 16], &packet).is_err());
    for n in [0, 15, packet.len() - 1] {
        assert!(open(&[7; 32], "link-a", &[3; 16], &packet[..n]).is_err());
    }
    let mut forged = packet;
    forged[0] ^= 1;
    assert!(open(&[7; 32], "link-a", &[3; 16], &forged).is_err());
}
