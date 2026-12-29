use super::*;

// TwinDesk's driven keepalive guard: a frozen controller must not leave a drag
// or modifier down. Receiver UI ticks must never extend a sender's hold.
#[test]
fn held_input_expires_once_and_can_be_refreshed_by_the_controller() {
    let now = Instant::now();
    let mut guard = HoldGuard::default();
    assert!(!guard.release_due(now));
    guard.received(now);
    assert!(!guard.release_due(now + Duration::from_secs(1)));
    guard.received(now + Duration::from_secs(1));
    assert!(!guard.release_due(now + Duration::from_secs(2)));
    assert!(guard.release_due(now + Duration::from_millis(2800)));
    assert!(!guard.release_due(now + Duration::from_secs(4)));
}

#[test]
fn stale_or_wrong_device_cannot_renew_consent() {
    let now = Instant::now();
    let (mut session, _rx) = Consent::new("a".into(), now);
    assert!(!session.renew("b", now + Duration::from_secs(4)));
    assert!(!session.renew("a", now + Duration::from_secs(5)));
    let (mut session, rx) = Consent::new("a".into(), now);
    assert!(session.renew("a", now + Duration::from_secs(4)));
    assert!(session.renew("a", now + Duration::from_secs(7)));
    drop(rx);
    assert!(!session.renew("a", now + Duration::from_secs(8)));
}

#[test]
fn stop_is_final_even_if_a_refresh_is_in_flight() {
    let now = Instant::now();
    let (mut consent, rx) = Consent::new("phone".into(), now);
    consent.expires.send_replace(None);
    assert!(!consent.renew("phone", now + Duration::from_millis(1)));
    assert!(rx.borrow().is_none());
}

// TwinDesk's independent keyboard and pointer permissions. Enforce them
// after decoding and before invoking either the desktop or Android adapter.
#[test]
fn restricted_grants_filter_mixed_batches_without_losing_reset() {
    use InputEvent::*;
    let click = Button {
        button: 0,
        down: true,
    };
    let key = Key {
        code: "KeyC".into(),
        down: true,
        mods: None,
        swap: false,
    };
    let text = Text { text: "hi".into() };
    let home = Action {
        name: "home".into(),
    };
    let mut mouse = vec![
        click.clone(),
        key.clone(),
        text.clone(),
        home.clone(),
        Action {
            name: "spaceRight".into(),
        },
        Reset,
    ];
    let mut keyboard = mouse.clone();
    let mut full = mouse.clone();
    full.retain(|event| Scope::All.allows(event));
    assert_eq!(full, mouse);
    mouse.retain(|event| Scope::Mouse.allows(event));
    keyboard.retain(|event| Scope::Keyboard.allows(event));
    assert_eq!(mouse, vec![click, Reset]);
    assert_eq!(keyboard, vec![key, text, Reset]);
}
